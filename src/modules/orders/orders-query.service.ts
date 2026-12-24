import { Injectable } from '@nestjs/common';
import { z } from 'zod';

import type {
  Order,
  OrderStatus,
  OrderSummary,
  OrderTracking,
  Paginated,
  User,
} from '../../contract/types/index.js';
import { normalizeBdPhone } from '../../contract/validation.js';
import { AppException } from '../../core/errors/app-exception.js';
import { ErrorCode } from '../../core/errors/error-codes.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { RateLimitService } from '../../core/rate-limit/rate-limit.service.js';
import { serviceUnavailable } from '../../core/rate-limit/rate-limit.guard.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { AccessTokensService } from './access-tokens.service.js';
import { ORDER_INCLUDE, type OrderRow, toOrder, toSummary, toTracking } from './order-mappers.js';
import { OrderReleaseService } from './order-release.service.js';
import { customerCanCancel } from './order-state.js';

/** Tracking tries per order number per hour (a known number cannot be paired with phones). */
export const TRACK_PER_ORDER = { name: 'track-order', limit: 10, windowSeconds: 3600 } as const;

const ORDER_STATUSES: readonly OrderStatus[] = [
  'pending',
  'confirmed',
  'packed',
  'shipped',
  'delivered',
  'cancelled',
  'returned',
];

export const trackSchema = z.object({
  orderNumber: z.string().max(40).optional(),
  phone: z.string().max(40).optional(),
});

const orderNotFound = (message = 'Order not found.') =>
  new AppException(404, ErrorCode.ORDER_NOT_FOUND, message);

/** The customer's own orders: theirs, or guest orders placed with their (verified) phone. */
function ownedBy(user: User): Prisma.OrderWhereInput {
  return { OR: [{ userId: user.id }, { userId: null, phone: user.phone }] };
}

/** Lenient paging like the mock: bad numbers fall back, page clamps to the last page. */
function int(value: unknown, fallback: number): number {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) ? n : fallback;
}

@Injectable()
export class OrdersQueryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tokens: AccessTokensService,
    private readonly limits: RateLimitService,
    private readonly release: OrderReleaseService,
  ) {}

  /** POST /orders/access — the guest confirmation page. */
  async byAccessToken(token: unknown): Promise<Order> {
    const orderId = await this.tokens.resolve(token);
    const row = orderId
      ? await this.prisma.order.findUnique({ where: { id: orderId }, include: ORDER_INCLUDE })
      : null;
    if (!row) throw orderNotFound('Order not found or the link has expired.');
    return toOrder(row);
  }

  /** POST /orders/track — number AND phone must match; one answer for every miss. */
  async track(input: z.output<typeof trackSchema>): Promise<OrderTracking> {
    const orderNumber = (input.orderNumber ?? '').trim().toUpperCase();
    const phone = normalizeBdPhone(input.phone ?? '');
    const notFound = orderNotFound('No order found with that order number and phone number.');
    if (!orderNumber) throw notFound;
    let allowed: boolean;
    try {
      allowed = (
        await this.limits.hit(
          TRACK_PER_ORDER.name,
          orderNumber,
          TRACK_PER_ORDER.limit,
          TRACK_PER_ORDER.windowSeconds,
        )
      ).allowed;
    } catch {
      throw serviceUnavailable(); // fail closed: no unlimited guessing while Redis is down
    }
    if (!allowed) {
      throw new AppException(
        429,
        ErrorCode.RATE_LIMITED,
        'Too many attempts. Please try again later.',
      );
    }
    const row = await this.prisma.order.findFirst({
      where: { orderNumber, phone },
      include: ORDER_INCLUDE,
    });
    if (!row) throw notFound;
    return toTracking(row);
  }

  /** GET /me/orders */
  async listMine(user: User, query: Record<string, unknown>): Promise<Paginated<OrderSummary>> {
    const status = ORDER_STATUSES.includes(query.status as OrderStatus)
      ? (query.status as OrderStatus)
      : undefined;
    const pageSize = Math.min(50, Math.max(1, int(query.pageSize, 10)));
    const where: Prisma.OrderWhereInput = { AND: [ownedBy(user), status ? { status } : {}] };
    const total = await this.prisma.order.count({ where });
    const pages = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(pages, Math.max(1, int(query.page, 1)));
    const rows = await this.prisma.order.findMany({
      where,
      include: ORDER_INCLUDE,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: (page - 1) * pageSize,
      take: pageSize,
    });
    return { items: rows.map(toSummary), page, pageSize, total };
  }

  /** The customer's own order row (pay endpoint); someone else's order is "not found". */
  async ownRow(user: User, orderNumber: string): Promise<OrderRow> {
    const row = await this.prisma.order.findFirst({
      where: { AND: [{ orderNumber: orderNumber.trim().toUpperCase() }, ownedBy(user)] },
      include: ORDER_INCLUDE,
    });
    if (!row) throw orderNotFound();
    return row;
  }

  /** The order an access token opens (payment retry). */
  async rowByAccessToken(token: unknown): Promise<OrderRow> {
    const orderId = await this.tokens.resolve(token);
    const row = orderId
      ? await this.prisma.order.findUnique({ where: { id: orderId }, include: ORDER_INCLUDE })
      : null;
    if (!row) throw orderNotFound('Order not found or the link has expired.');
    return row;
  }

  /** GET /me/orders/:orderNumber — someone else's order is "not found". */
  async getMine(user: User, orderNumber: string): Promise<Order> {
    const row = await this.prisma.order.findFirst({
      where: { AND: [{ orderNumber: orderNumber.trim().toUpperCase() }, ownedBy(user)] },
      include: ORDER_INCLUDE,
    });
    if (!row) throw orderNotFound();
    return toOrder(row);
  }

  /** POST /me/orders/:orderNumber/cancel — only while pending and not paid. */
  async cancelMine(user: User, orderNumber: string): Promise<Order> {
    const number = orderNumber.trim().toUpperCase();
    const orderId = await this.release.transaction(async (tx) => {
      const order = await this.release.lockOrder(tx, { orderNumber: number });
      const mine =
        order &&
        (order.userId === user.id || (order.userId === null && order.phone === user.phone));
      if (!order || !mine) throw orderNotFound();
      if (!customerCanCancel(order)) {
        throw new AppException(
          409,
          ErrorCode.ORDER_NOT_CANCELLABLE,
          'This order can no longer be cancelled. Please contact us for help.',
        );
      }
      await this.release.release(tx, order, {
        reason: 'cancelled_by_customer',
        note: 'Cancelled by customer',
        actor: 'customer',
        inventoryReason: 'order_cancelled',
        sessionStatus: 'cancelled',
      });
      return order.id;
    });
    const row = await this.prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      include: ORDER_INCLUDE,
    });
    return toOrder(row);
  }
}
