import { Injectable } from '@nestjs/common';
import { z } from 'zod';

import { imageAsset, iso } from '../../../contract/mappers.js';
import type { OrderStatus, Paginated } from '../../../contract/types/index.js';
import { normalizeBdPhone } from '../../../contract/validation.js';
import { AppException } from '../../../core/errors/app-exception.js';
import { ErrorCode } from '../../../core/errors/error-codes.js';
import { validationException } from '../../../core/errors/validation.js';
import { type PageRequest, paginated } from '../../../core/http/pagination.js';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import { type Clock, InjectClock } from '../../../core/time/clock.js';
import type { Prisma, RefundMethod } from '../../../generated/prisma/client.js';
import type { AdminPrincipal } from '../../admin/admin-session.service.js';
import type { PermissionCode } from '../../admin/permissions.js';
import { type AuditActor, AuditService } from '../../audit-log/audit.service.js';
import { recomputeProductAggregates } from '../../catalog/product-aggregates.js';
import { CouponsService } from '../../coupons/coupons.service.js';
import { SettingsService } from '../../settings/settings.service.js';
import { sortedUnique } from '../order-locks.js';
import { type OrderRow, toOrder } from '../order-mappers.js';
import { orderRefundable, SEPARATE_MONEY_REASONS } from '../order-refunds.js';
import { OrderReleaseService } from '../order-release.service.js';
import { canTransition, ORDER_TRANSITIONS } from '../order-state.js';

type Tx = Prisma.TransactionClient;

/* ─── Input schemas ───────────────────────────────────────────────────────── */

const versionSchema = z.int().min(1);
const customerNote = z.string().trim().max(300).optional();

/** https only (no javascript:, data:, http:), no credentials in the URL. */
const httpsUrl = z
  .string()
  .trim()
  .max(500)
  .refine(
    (value) => {
      try {
        const url = new URL(value);
        return url.protocol === 'https:' && url.hostname !== '' && !url.username && !url.password;
      } catch {
        return false;
      }
    },
    { error: 'Use an https:// link' },
  );

export const courierSchema = z.strictObject({
  name: z.string().trim().min(1, 'Courier name is required').max(80),
  /** Required unless ownDelivery. */
  trackingNumber: z.string().trim().max(80).optional(),
  trackingUrl: httpsUrl.nullable().optional(),
  /** The shop's own delivery person: no tracking number needed. */
  ownDelivery: z.boolean().optional(),
});
type CourierInput = z.output<typeof courierSchema>;

export const statusChangeSchema = z.strictObject({
  version: versionSchema,
  /** cancel / delivery-failed / return have their own endpoints. */
  to: z.enum(['confirmed', 'packed', 'shipped', 'delivered']),
  /** Shown to the customer in the status history. */
  note: customerNote,
  /** Required for "shipped". */
  courier: courierSchema.optional(),
});

export const shippingSchema = z.strictObject({ version: versionSchema, courier: courierSchema });

export const CANCEL_REASONS = [
  'customer_request',
  'out_of_stock',
  'payment_issue',
  'fraud_suspected',
  'other',
] as const;
export const cancelSchema = z
  .strictObject({
    version: versionSchema,
    reason: z.enum(CANCEL_REASONS),
    /** Staff only (audit). Required for "other". */
    note: z.string().trim().max(500).optional(),
  })
  .refine((v) => v.reason !== 'other' || (v.note ?? '').length > 0, {
    error: 'Describe the reason',
    path: ['note'],
  });

const dispositionSchema = z.enum(['restock', 'damaged']);
const lineSchema = z.strictObject({ itemId: z.uuid(), disposition: dispositionSchema });

export const deliveryFailedSchema = z.strictObject({
  version: versionSchema,
  /** Staff only: what the courier reported. */
  note: z.string().trim().min(1, 'A note is required').max(500),
  /** Default: every line restocked. */
  items: z.array(lineSchema).max(100).optional(),
});

export const returnSchema = z.strictObject({
  version: versionSchema,
  note: z.string().trim().min(1, 'A note is required').max(500),
  /** Every line of the order, exactly once (whole-order returns only). */
  items: z.array(lineSchema).min(1).max(100),
  /** Allow a return after settings.returns.returnWindowDays (the note says why). */
  overrideWindow: z.boolean().optional(),
  /** A pending refund row (processed in B5b-1b). Needs refunds.create. */
  refund: z
    .strictObject({
      amount: z.int().min(1),
      method: z.enum(['bkash', 'nagad', 'bank', 'card']).optional(),
    })
    .optional(),
});

export const noteSchema = z.strictObject({
  version: versionSchema,
  internalNote: z.string().trim().max(2000).nullable(),
});

export const listSchema = z.object({
  q: z.string().trim().max(40).optional(),
  status: z
    .enum(['pending', 'confirmed', 'packed', 'shipped', 'delivered', 'cancelled', 'returned'])
    .optional(),
  paymentStatus: z.enum(['unpaid', 'pending', 'paid', 'failed', 'refunded']).optional(),
  paymentMethod: z.enum(['cod', 'bkash', 'nagad', 'card']).optional(),
  /** Asia/Dhaka calendar days, inclusive. */
  from: z.iso.date().optional(),
  to: z.iso.date().optional(),
  needsReview: z.boolean().optional(),
  sort: z.enum(['newest', 'oldest', 'total_desc', 'total_asc']).optional(),
  /** Internal: one customer's account orders (admin customers). */
  userId: z.uuid().optional(),
});
export type OrderListFilters = z.output<typeof listSchema>;

/** Staff refunds by hand; automatic reasons (duplicate, late, mismatch, review) are not allowed. */
export const MANUAL_REFUND_REASONS = [
  'customer_return',
  'partial_return',
  'missing_item',
  'damaged_item',
  'price_adjustment',
  'goodwill',
  'other',
] as const;
export const refundCreateSchema = z
  .strictObject({
    amount: z.number().int().positive(),
    method: z.enum(['bkash', 'nagad', 'bank', 'card']).optional(),
    reason: z.enum(MANUAL_REFUND_REASONS),
    note: z.string().trim().min(1).max(1000).optional(),
  })
  .refine((v) => v.reason !== 'other' || !!v.note, {
    message: 'Add a note for "other"',
    path: ['note'],
  });

/* ─── Views ───────────────────────────────────────────────────────────────── */

/** 01712345678 → 017•••••678 (lists). */
export function maskPhone(phone: string): string {
  return phone.length >= 7 ? `${phone.slice(0, 3)}•••••${phone.slice(-3)}` : '•••';
}

const DHAKA_OFFSET = '+06:00';

export interface AdminOrderListItem {
  id: string;
  orderNumber: string;
  status: OrderStatus;
  paymentMethod: string;
  paymentStatus: string;
  total: number;
  itemCount: number;
  customerName: string;
  phone: string;
  needsReview: boolean;
  createdAt: string;
}

const DETAIL_INCLUDE = {
  items: { orderBy: { id: 'asc' } },
  statusEvents: {
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    include: { adminUser: { select: { id: true, name: true } } },
  },
  payments: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
  refunds: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
  returnItems: { orderBy: { id: 'asc' } },
  couponRedemption: true,
  user: { select: { id: true, name: true, phone: true, email: true, status: true } },
} as const satisfies Prisma.OrderInclude;
type DetailRow = Prisma.OrderGetPayload<{ include: typeof DETAIL_INCLUDE }>;

type AdminAction = 'confirm' | 'pack' | 'ship' | 'deliver' | 'cancel' | 'deliveryFailed' | 'return';

const notFound = () => new AppException(404, ErrorCode.ORDER_NOT_FOUND, 'Order not found.');
const fieldError = (field: string, message: string) =>
  validationException([{ message, path: field.split('.') }]);
const versionConflict = (currentVersion: number) =>
  new AppException(
    409,
    ErrorCode.VERSION_CONFLICT,
    'This order changed since you loaded it. Reload and try again.',
    { currentVersion },
  );
const invalidTransition = (from: OrderStatus, to: OrderStatus) =>
  new AppException(
    409,
    ErrorCode.INVALID_ORDER_TRANSITION,
    `A ${from} order cannot be ${to === 'returned' ? 'marked returned' : `moved to ${to}`}.`,
    { from, to, allowed: ORDER_TRANSITIONS[from] },
  );

function requirePermission(admin: AdminPrincipal, permission: PermissionCode, what: string) {
  if (!admin.permissions.has(permission)) {
    throw new AppException(403, ErrorCode.FORBIDDEN, `You are not allowed to ${what}.`);
  }
}

/** Customer-visible history notes (staff reasons stay in the audit log). */
const CANCEL_NOTES: Record<(typeof CANCEL_REASONS)[number], string> = {
  customer_request: 'Cancelled at your request',
  out_of_stock: 'Cancelled: an item is out of stock',
  payment_issue: 'Cancelled: payment problem',
  fraud_suspected: 'Cancelled by the store',
  other: 'Cancelled by the store',
};
const STATUS_NOTES: Record<'confirmed' | 'packed' | 'delivered', string> = {
  confirmed: 'Order confirmed',
  packed: 'Packed and ready to ship',
  delivered: 'Delivered',
};

/**
 * Staff order management (B5b-1a). Every write: the order row lock (FOR NO KEY UPDATE), the
 * version the admin loaded (409 when anything changed since — a trigger bumps orders.version on
 * every update, whatever the path), the state machine, then the change, timeline event and
 * audit row in ONE transaction. Lock order (order-locks.ts): order → payments → variants (id
 * ASC) → coupon → products (id ASC).
 */
@Injectable()
export class AdminOrdersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly release: OrderReleaseService,
    private readonly coupons: CouponsService,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
    @InjectClock() private readonly clock: Clock,
  ) {}

  /* ─── Read ─── */

  async list(filters: OrderListFilters, page: PageRequest): Promise<Paginated<AdminOrderListItem>> {
    const and: Prisma.OrderWhereInput[] = [];
    if (filters.q) {
      const q = filters.q.trim();
      const phone = normalizeBdPhone(q);
      if (/^01[3-9]\d{8}$/.test(phone)) and.push({ phone });
      else and.push({ orderNumber: q.toUpperCase() });
    }
    if (filters.userId) and.push({ userId: filters.userId });
    if (filters.status) and.push({ status: filters.status });
    if (filters.paymentStatus) and.push({ paymentStatus: filters.paymentStatus });
    if (filters.paymentMethod) and.push({ paymentMethod: filters.paymentMethod });
    if (filters.from)
      and.push({ createdAt: { gte: new Date(`${filters.from}T00:00:00${DHAKA_OFFSET}`) } });
    if (filters.to) {
      const end = new Date(`${filters.to}T00:00:00${DHAKA_OFFSET}`);
      end.setUTCDate(end.getUTCDate() + 1);
      and.push({ createdAt: { lt: end } });
    }
    if (filters.needsReview !== undefined) {
      const some = { payments: { some: { reviewReason: { not: null }, reviewResolution: null } } };
      and.push(filters.needsReview ? some : { NOT: some });
    }
    const where: Prisma.OrderWhereInput = { AND: and };
    const orderBy: Prisma.OrderOrderByWithRelationInput[] =
      filters.sort === 'oldest'
        ? [{ createdAt: 'asc' }]
        : filters.sort === 'total_desc'
          ? [{ total: 'desc' }]
          : filters.sort === 'total_asc'
            ? [{ total: 'asc' }]
            : [{ createdAt: 'desc' }];
    const [rows, total] = await Promise.all([
      this.prisma.order.findMany({
        where,
        orderBy: [...orderBy, { id: 'desc' }],
        skip: page.offset,
        take: page.pageSize,
        include: {
          items: { select: { quantity: true } },
          payments: {
            where: { reviewReason: { not: null }, reviewResolution: null },
            select: { id: true },
          },
        },
      }),
      this.prisma.order.count({ where }),
    ]);
    return paginated(
      rows.map((row) => ({
        id: row.id,
        orderNumber: row.orderNumber,
        status: row.status,
        paymentMethod: row.paymentMethod,
        paymentStatus: row.paymentStatus,
        total: row.total,
        itemCount: row.items.reduce((sum, i) => sum + i.quantity, 0),
        customerName: fullName(row.shippingAddress),
        phone: maskPhone(row.phone),
        needsReview: row.payments.length > 0,
        createdAt: iso(row.createdAt),
      })),
      total,
      page,
    );
  }

  async get(admin: AdminPrincipal, id: string) {
    const row = await this.prisma.order.findUnique({ where: { id }, include: DETAIL_INCLUDE });
    if (!row) throw notFound();
    return this.toDetail(admin, row);
  }

  /* ─── Status changes ─── */

  /** confirmed / packed / shipped / delivered. Online orders move only once paid. */
  async changeStatus(
    admin: AdminPrincipal,
    actor: AuditActor,
    id: string,
    input: z.output<typeof statusChangeSchema>,
  ) {
    await this.write(async (tx) => {
      const order = await this.lock(tx, id, input.version);
      const { to } = input;
      if (!canTransition(order.status, to)) throw invalidTransition(order.status, to);
      assertPaidIfOnline(order);
      const now = this.clock.now();
      let courier: ReturnType<typeof courierColumns> | null = null;
      if (to === 'shipped') {
        if (!input.courier) throw fieldError('courier.name', 'Courier name is required');
        courier = courierColumns(input.courier);
      } else if (input.courier) {
        throw fieldError('courier', 'Courier details are set when the order is shipped');
      }
      const note =
        input.note ||
        (to === 'shipped'
          ? courier!.ownDelivery
            ? 'Out for delivery with our delivery team'
            : `Handed to ${courier!.courierName}`
          : STATUS_NOTES[to]);
      await tx.order.update({
        where: { id },
        data: {
          status: to,
          ...(courier ?? {}),
          ...(to === 'delivered' ? { deliveredAt: now } : {}),
          // Cash on delivery: the courier collected the money.
          ...(to === 'delivered' && order.paymentMethod === 'cod'
            ? { paymentStatus: 'paid' as const }
            : {}),
          updatedAt: now,
          statusEvents: {
            create: {
              status: to,
              note,
              actorType: 'admin',
              adminUserId: admin.adminId,
              createdAt: now,
            },
          },
        },
      });
      // sold_count + on delivered (product-aggregates.ts: historic counter, never recomputed).
      if (to === 'delivered') await this.addSold(tx, order, +1);
      await this.audit.record(tx, actor, {
        action: 'order.status_changed',
        entityType: 'order',
        entityId: id,
        before: { status: order.status, paymentStatus: order.paymentStatus },
        after: {
          status: to,
          paymentStatus:
            to === 'delivered' && order.paymentMethod === 'cod' ? 'paid' : order.paymentStatus,
          ...(courier ?? {}),
          note,
        },
      });
    });
    return this.get(admin, id);
  }

  /** Corrects the courier details of a shipped order. */
  async updateShipping(
    admin: AdminPrincipal,
    actor: AuditActor,
    id: string,
    input: z.output<typeof shippingSchema>,
  ) {
    await this.write(async (tx) => {
      const order = await this.lock(tx, id, input.version);
      if (order.status !== 'shipped') {
        throw new AppException(
          409,
          ErrorCode.INVALID_ORDER_TRANSITION,
          'Courier details can be changed only while the order is shipped.',
          { status: order.status },
        );
      }
      const courier = courierColumns(input.courier);
      await tx.order.update({ where: { id }, data: { ...courier, updatedAt: this.clock.now() } });
      await this.audit.record(tx, actor, {
        action: 'order.courier_updated',
        entityType: 'order',
        entityId: id,
        before: {
          courierName: order.courierName,
          trackingNumber: order.trackingNumber,
          trackingUrl: order.trackingUrl,
          ownDelivery: order.ownDelivery,
        },
        after: courier,
      });
    });
    return this.get(admin, id);
  }

  /**
   * Staff cancel (pending / confirmed / packed): stock and coupon back exactly once (the order
   * lock + status check), open sessions cancelled. A paid order gets a pending refund of what is
   * still refundable; paymentStatus stays "paid" until the refund is processed (B5b-1b).
   */
  async cancel(
    admin: AdminPrincipal,
    actor: AuditActor,
    id: string,
    input: z.output<typeof cancelSchema>,
  ) {
    await this.write(async (tx) => {
      const order = await this.lock(tx, id, input.version);
      if (!canTransition(order.status, 'cancelled')) {
        throw invalidTransition(order.status, 'cancelled');
      }
      const now = this.clock.now();
      // Payments (lock order 3) before the release's variants (4).
      const refund =
        // Paid: the rest of the order's money (none left, e.g. refunded by hand: no row).
        order.paymentStatus === 'paid' && (await this.refundable(tx, order)) > 0
          ? await this.queueRefund(tx, order, { reason: 'admin_cancel', now })
          : null;
      await this.release.release(tx, order, {
        reason: `admin:${input.reason}`,
        note: CANCEL_NOTES[input.reason],
        actor: 'admin',
        adminUserId: admin.adminId,
        inventoryReason: 'order_cancelled',
        sessionStatus: 'cancelled',
      });
      await this.audit.record(tx, actor, {
        action: 'order.cancelled',
        entityType: 'order',
        entityId: id,
        before: { status: order.status, paymentStatus: order.paymentStatus },
        after: {
          status: 'cancelled',
          reason: input.reason,
          note: input.note ?? null,
          refund: refund ? { id: refund.id, amount: refund.amount } : null,
        },
      });
    });
    return this.get(admin, id);
  }

  /**
   * The parcel came back undelivered (shipped → returned, return_reason delivery_failed):
   * lines restocked (or kept out as damaged), coupon released (the customer never got the
   * goods), sold_count unchanged (it never counted), COD stays unpaid, a paid online order gets
   * a pending full refund.
   */
  async deliveryFailed(
    admin: AdminPrincipal,
    actor: AuditActor,
    id: string,
    input: z.output<typeof deliveryFailedSchema>,
  ) {
    await this.write(async (tx) => {
      const order = await this.lock(tx, id, input.version);
      if (order.status !== 'shipped') throw invalidTransition(order.status, 'returned');
      const lines = dispositions(order, input.items, false);
      const now = this.clock.now();
      const refund =
        // Paid: the rest of the order's money (none left, e.g. refunded by hand: no row).
        order.paymentStatus === 'paid' && (await this.refundable(tx, order)) > 0
          ? await this.queueRefund(tx, order, { reason: 'delivery_failed', now })
          : null;
      await this.restock(tx, order, lines, admin.adminId, now);
      await this.coupons.release(tx, order.id);
      await tx.order.update({
        where: { id },
        data: {
          status: 'returned',
          returnReason: 'delivery_failed',
          returnedAt: now,
          updatedAt: now,
          statusEvents: {
            create: {
              status: 'returned',
              note: 'Delivery not completed — the parcel came back to us',
              actorType: 'admin',
              adminUserId: admin.adminId,
              createdAt: now,
            },
          },
        },
      });
      await recomputeProductAggregates(tx, productIds(order), { only: 'stock' });
      await this.audit.record(tx, actor, {
        action: 'order.delivery_failed',
        entityType: 'order',
        entityId: id,
        before: { status: order.status },
        after: {
          status: 'returned',
          note: input.note,
          lines: lines.map((l) => ({ itemId: l.item.id, disposition: l.disposition })),
          couponReleased: order.couponId !== null,
          refund: refund ? { id: refund.id, amount: refund.amount } : null,
        },
      });
    });
    return this.get(admin, id);
  }

  /**
   * Whole-order return after delivery (delivered → returned, customer_return): every line
   * restocked or damaged, sold_count −, coupon kept (the order was completed), optional pending
   * refund (refunds.create). One problem item = keep the order delivered (partial refund in
   * B5b-1b + a stock adjustment), never a partial return.
   */
  async returnOrder(
    admin: AdminPrincipal,
    actor: AuditActor,
    id: string,
    input: z.output<typeof returnSchema>,
  ) {
    if (input.refund) requirePermission(admin, 'refunds.create', 'record refunds');
    await this.write(async (tx) => {
      const order = await this.lock(tx, id, input.version);
      if (order.status !== 'delivered') throw invalidTransition(order.status, 'returned');
      const lines = dispositions(order, input.items, true);
      const now = this.clock.now();
      const { returnWindowDays } = await this.settings.get('returns');
      const deadline = order.deliveredAt
        ? order.deliveredAt.getTime() + returnWindowDays * 86_400_000
        : Number.POSITIVE_INFINITY;
      if (now.getTime() > deadline && !input.overrideWindow) {
        throw new AppException(
          409,
          ErrorCode.RETURN_WINDOW_PASSED,
          `The ${returnWindowDays}-day return window has passed. Confirm the override to accept it anyway.`,
          { deliveredAt: order.deliveredAt ? iso(order.deliveredAt) : null, returnWindowDays },
        );
      }
      const refund = input.refund
        ? await this.queueRefund(tx, order, {
            reason: 'customer_return',
            now,
            amount: input.refund.amount,
            method: input.refund.method,
          })
        : null;
      await this.restock(tx, order, lines, admin.adminId, now);
      await tx.order.update({
        where: { id },
        data: {
          status: 'returned',
          returnReason: 'customer_return',
          returnedAt: now,
          updatedAt: now,
          statusEvents: {
            create: {
              status: 'returned',
              note: 'Order returned',
              actorType: 'admin',
              adminUserId: admin.adminId,
              createdAt: now,
            },
          },
        },
      });
      // sold_count − on returned (it was added on delivered).
      await this.addSold(tx, order, -1);
      await recomputeProductAggregates(tx, productIds(order), { only: 'stock' });
      await this.audit.record(tx, actor, {
        action: 'order.returned',
        entityType: 'order',
        entityId: id,
        before: { status: order.status },
        after: {
          status: 'returned',
          note: input.note,
          overrideWindow: now.getTime() > deadline,
          lines: lines.map((l) => ({ itemId: l.item.id, disposition: l.disposition })),
          refund: refund ? { id: refund.id, amount: refund.amount, method: refund.method } : null,
        },
      });
    });
    return this.get(admin, id);
  }

  /**
   * A refund staff record by hand (partial allowed). Under the order row lock, so it can never
   * pass the ceiling together with a return, cancel or another refund. No order version: the
   * order itself does not change; the ceiling is what matters.
   */
  async createRefund(
    admin: AdminPrincipal,
    actor: AuditActor,
    id: string,
    input: z.output<typeof refundCreateSchema>,
  ) {
    const refund = await this.write(async (tx) => {
      const order = await this.release.lockOrder(tx, { id });
      if (!order) throw notFound();
      const now = this.clock.now();
      const created = await this.queueRefund(tx, order, {
        reason: input.reason,
        now,
        amount: input.amount,
        method: input.method,
        note: input.note,
      });
      await this.audit.record(tx, actor, {
        action: 'refund.created',
        entityType: 'refund',
        entityId: created.id,
        after: {
          orderId: id,
          amount: created.amount,
          method: created.method,
          reason: created.reason,
          note: input.note ?? null,
        },
      });
      return created;
    });
    return { id: refund.id, order: await this.get(admin, id) };
  }

  async setNote(
    admin: AdminPrincipal,
    actor: AuditActor,
    id: string,
    input: z.output<typeof noteSchema>,
  ) {
    await this.write(async (tx) => {
      const order = await this.lock(tx, id, input.version);
      const internalNote = input.internalNote || null;
      await tx.order.update({ where: { id }, data: { internalNote, updatedAt: this.clock.now() } });
      await this.audit.record(tx, actor, {
        action: 'order.note_updated',
        entityType: 'order',
        entityId: id,
        before: { internalNote: order.internalNote },
        after: { internalNote },
      });
    });
    return this.get(admin, id);
  }

  /* ─── Helpers ─── */

  private async lock(tx: Tx, id: string, version: number): Promise<OrderRow> {
    const order = await this.release.lockOrder(tx, { id });
    if (!order) throw notFound();
    if (order.version !== version) throw versionConflict(order.version);
    return order;
  }

  /**
   * Under the order lock: a pending refund of the order's own money. Ceiling = what the order
   * was paid minus its refunds that are not failed (extra/mismatched payments have their own
   * automatic refunds and do not count). Online: tied to the order's paid session (its row is
   * locked; the DB trigger also caps refunds at captured_amount). COD: no payment row.
   */
  private async queueRefund(
    tx: Tx,
    order: OrderRow,
    options: { reason: string; now: Date; amount?: number; method?: RefundMethod; note?: string },
  ) {
    const refundable = await this.refundable(tx, order);
    const amount = options.amount ?? refundable;
    if (amount <= 0 || amount > refundable) {
      throw new AppException(
        422,
        ErrorCode.REFUND_EXCEEDS_PAID,
        `At most ৳${(refundable / 100).toFixed(2)} can still be refunded for this order.`,
        { refundable },
      );
    }
    let paymentId: string | null = null;
    let method: RefundMethod;
    if (order.paymentMethod === 'cod') {
      if (!options.method || options.method === 'card') {
        throw fieldError('refund.method', 'Choose how the money goes back (bKash, Nagad or bank)');
      }
      method = options.method;
    } else {
      const [payment] = await tx.$queryRaw<Array<{ id: string; method: RefundMethod }>>`
        SELECT p.id, p.method::text::refund_method AS method FROM payments p
        WHERE p.order_id = ${order.id}::uuid AND p.status = 'paid'
          AND NOT EXISTS (SELECT 1 FROM refunds r WHERE r.payment_id = p.id
                          AND r.reason = ANY(${SEPARATE_MONEY_REASONS}::text[]))
        ORDER BY p.paid_at NULLS LAST, p.id LIMIT 1
        FOR NO KEY UPDATE OF p`;
      if (!payment) throw new Error(`paid order ${order.id} has no paid session`);
      paymentId = payment.id;
      method = options.method ?? payment.method;
    }
    return tx.refund.create({
      data: {
        orderId: order.id,
        paymentId,
        amount,
        method,
        status: 'pending',
        reason: options.reason,
        note: options.note ?? null,
        createdAt: options.now,
        updatedAt: options.now,
      },
    });
  }

  private refundable(
    db: Tx | PrismaService,
    order: Pick<OrderRow, 'id' | 'total' | 'paymentStatus'>,
  ) {
    return orderRefundable(db, order);
  }

  /** Restock lines (ledger return_restock) and record every line's disposition. */
  private async restock(
    tx: Tx,
    order: OrderRow,
    lines: Line[],
    adminUserId: string,
    now: Date,
  ): Promise<void> {
    const byVariant = new Map<string, number>();
    for (const line of lines) {
      if (line.disposition !== 'restock') continue;
      const { variantId, quantity } = line.item;
      byVariant.set(variantId, (byVariant.get(variantId) ?? 0) + quantity);
    }
    for (const variantId of sortedUnique(byVariant.keys())) {
      const quantity = byVariant.get(variantId)!;
      const [row] = await tx.$queryRaw<Array<{ stock: number }>>`
        UPDATE product_variants SET stock = stock + ${quantity}, updated_at = ${now}
        WHERE id = ${variantId}::uuid RETURNING stock`;
      await tx.inventoryMovement.create({
        data: {
          variantId,
          delta: quantity,
          stockAfter: row!.stock,
          reason: 'return_restock',
          orderId: order.id,
          adminUserId,
          note: order.status === 'shipped' ? 'Delivery failed' : 'Customer return',
          createdAt: now,
        },
      });
    }
    // Unique per order item: a second return of the same order cannot slip through.
    await tx.orderReturnItem.createMany({
      data: lines.map((line) => ({
        orderId: order.id,
        orderItemId: line.item.id,
        quantity: line.item.quantity,
        disposition: line.disposition,
        adminUserId,
        createdAt: now,
      })),
    });
  }

  /** products.sold_count ± the order's units, products in id order (lock order 6). */
  private async addSold(tx: Tx, order: OrderRow, sign: 1 | -1): Promise<void> {
    const units = new Map<string, number>();
    for (const item of order.items) {
      units.set(item.productId, (units.get(item.productId) ?? 0) + item.quantity);
    }
    for (const productId of sortedUnique(units.keys())) {
      const delta = sign * units.get(productId)!;
      await tx.$executeRaw`
        UPDATE products SET sold_count = GREATEST(sold_count + ${delta}, 0)
        WHERE id = ${productId}::uuid`;
    }
  }

  private write<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.release.transaction(work);
  }

  private async toDetail(admin: AdminPrincipal, row: DetailRow) {
    const staff = admin.permissions.has('orders.notes');
    const base = toOrder(row);
    const refundable = await this.refundable(this.prisma, row);
    return {
      ...base,
      version: row.version,
      phone: row.phone,
      source: row.source,
      phoneVerified: row.phoneVerified,
      money: {
        subtotal: row.subtotal,
        itemDiscount: row.itemDiscount,
        shippingFee: row.shippingFee,
        shippingDiscount: row.shippingDiscount,
        total: row.total,
        refunded: row.refunds
          .filter((r) => r.status === 'processed')
          .reduce((sum, r) => sum + r.amount, 0),
        refundable,
      },
      ownDelivery: row.ownDelivery,
      courierName: row.courierName,
      trackingNumber: row.trackingNumber,
      trackingUrl: row.trackingUrl,
      deliveredAt: row.deliveredAt ? iso(row.deliveredAt) : null,
      cancelledAt: row.cancelledAt ? iso(row.cancelledAt) : null,
      cancelledReason: row.cancelledReason,
      returnReason: row.returnReason,
      returnedAt: row.returnedAt ? iso(row.returnedAt) : null,
      ...(staff
        ? { internalNote: row.internalNote, customerIp: row.customerIp, userAgent: row.userAgent }
        : {}),
      customer: row.user,
      coupon: row.couponRedemption
        ? { code: row.couponCode, discountAmount: row.couponRedemption.discountAmount }
        : row.couponCode
          ? { code: row.couponCode, discountAmount: 0, released: true }
          : null,
      events: row.statusEvents.map((e) => ({
        status: e.status,
        note: e.note,
        actorType: e.actorType,
        admin: e.adminUser,
        at: iso(e.createdAt),
      })),
      payments: row.payments.map((p) => ({
        id: p.id,
        method: p.method,
        gateway: p.gateway,
        status: p.status,
        amount: p.amount,
        currency: p.currency,
        capturedAmount: p.capturedAmount,
        gatewayTxnId: p.gatewayTxnId,
        reviewReason: p.reviewReason,
        reviewResolution: p.reviewResolution,
        reviewNote: p.reviewNote,
        reviewResolvedAt: p.reviewResolvedAt ? iso(p.reviewResolvedAt) : null,
        paidAt: p.paidAt ? iso(p.paidAt) : null,
        createdAt: iso(p.createdAt),
      })),
      refunds: row.refunds.map((r) => ({
        id: r.id,
        paymentId: r.paymentId,
        amount: r.amount,
        method: r.method,
        status: r.status,
        reason: r.reason,
        mode: r.mode,
        reference: r.reference,
        attempts: r.attempts,
        lastError: r.lastError,
        resolution: r.resolution,
        reviewReason: r.reviewReason,
        note: r.note,
        version: r.version,
        processedAt: r.processedAt ? iso(r.processedAt) : null,
        createdAt: iso(r.createdAt),
      })),
      returnItems: row.returnItems.map((r) => ({
        itemId: r.orderItemId,
        quantity: r.quantity,
        disposition: r.disposition,
      })),
      items: row.items.map((i) => ({
        id: i.id,
        productId: i.productId,
        variantId: i.variantId,
        productSlug: i.productSlug,
        name: i.name,
        variantName: i.variantName,
        sku: i.sku,
        image: imageAsset(i.image),
        unitPrice: i.unitPrice,
        quantity: i.quantity,
        lineTotal: i.lineTotal,
      })),
      actions: allowedActions(row),
    };
  }
}

/* ─── Pure helpers ────────────────────────────────────────────────────────── */

interface Line {
  item: OrderRow['items'][number];
  disposition: 'restock' | 'damaged';
}

/** Every line exactly once (return: required; delivery failed: default restock). */
function dispositions(
  order: OrderRow,
  input: Array<{ itemId: string; disposition: 'restock' | 'damaged' }> | undefined,
  required: boolean,
): Line[] {
  const given = new Map<string, 'restock' | 'damaged'>();
  for (const [index, line] of (input ?? []).entries()) {
    if (!order.items.some((item) => item.id === line.itemId)) {
      throw fieldError(`items.${index}.itemId`, 'Not a line of this order');
    }
    if (given.has(line.itemId)) throw fieldError(`items.${index}.itemId`, 'Listed twice');
    given.set(line.itemId, line.disposition);
  }
  if (required && given.size !== order.items.length) {
    throw fieldError('items', 'A return takes back the whole order: list every line');
  }
  return order.items.map((item) => ({ item, disposition: given.get(item.id) ?? 'restock' }));
}

function courierColumns(input: CourierInput) {
  const ownDelivery = input.ownDelivery === true;
  const trackingNumber = input.trackingNumber || null;
  if (!ownDelivery && !trackingNumber) {
    throw fieldError('courier.trackingNumber', 'Tracking number is required');
  }
  return {
    courierName: input.name,
    trackingNumber,
    trackingUrl: input.trackingUrl ?? null,
    ownDelivery,
  };
}

/** Online orders move forward only once the money is in. */
function assertPaidIfOnline(order: OrderRow) {
  if (order.paymentMethod !== 'cod' && order.paymentStatus !== 'paid') {
    throw new AppException(
      409,
      ErrorCode.ORDER_NOT_PAID,
      'This online order is not paid yet. It can be confirmed, packed or shipped only after the payment arrives.',
      { paymentMethod: order.paymentMethod, paymentStatus: order.paymentStatus },
    );
  }
}

function allowedActions(row: DetailRow): Record<AdminAction, boolean> {
  const paidOrCod = row.paymentMethod === 'cod' || row.paymentStatus === 'paid';
  const can = (to: OrderStatus) => canTransition(row.status, to);
  return {
    confirm: can('confirmed') && paidOrCod,
    pack: can('packed') && paidOrCod,
    ship: can('shipped') && paidOrCod,
    deliver: can('delivered') && paidOrCod,
    cancel: can('cancelled'),
    deliveryFailed: row.status === 'shipped',
    return: row.status === 'delivered',
  };
}

function fullName(address: unknown): string {
  const name = (address as { fullName?: unknown } | null)?.fullName;
  return typeof name === 'string' ? name : '';
}

function productIds(order: OrderRow): string[] {
  return sortedUnique(order.items.map((i) => i.productId));
}
