import { Injectable } from '@nestjs/common';

import { PrismaService } from '../../core/prisma/prisma.service.js';
import { type Clock, InjectClock } from '../../core/time/clock.js';
import type { InventoryReason, Prisma } from '../../generated/prisma/client.js';
import { recomputeProductAggregates } from '../catalog/product-aggregates.js';
import { CouponsService } from '../coupons/coupons.service.js';
import { PaymentSessionsService } from '../payments/payment-sessions.service.js';
import { sortedUnique } from './order-locks.js';
import { ORDER_INCLUDE, type OrderRow } from './order-mappers.js';
import { assertTransition } from './order-state.js';

type Tx = Prisma.TransactionClient;

export interface ReleaseOptions {
  /** cancelled_reason (staff only). Staff cancels: `admin:<reason>` (never revived). */
  reason: 'cancelled_by_customer' | 'payment_expired' | `admin:${string}`;
  /** Status history note shown to the customer. */
  note: string;
  actor: 'customer' | 'system' | 'admin';
  /** The admin who cancelled (actor admin). */
  adminUserId?: string;
  inventoryReason: Extract<InventoryReason, 'order_cancelled' | 'payment_expired'>;
  /** What happens to open gateway sessions. */
  sessionStatus: 'cancelled' | 'expired';
}

/**
 * Cancels an order and gives back what it held, in ONE transaction: stock (+ ledger rows),
 * the coupon use (redemption row deleted, used_count − 1), open payment sessions, and the
 * products' stock columns. Lock order (order-locks.ts): order row → payments → variants → coupon
 * → products.
 */
@Injectable()
export class OrderReleaseService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly coupons: CouponsService,
    private readonly sessions: PaymentSessionsService,
    @InjectClock() private readonly clock: Clock,
  ) {}

  /** SELECT … FOR NO KEY UPDATE, then the full row. null when it does not exist. */
  async lockOrder(
    tx: Tx,
    where: { id: string } | { orderNumber: string },
  ): Promise<OrderRow | null> {
    const locked =
      'id' in where
        ? await tx.$queryRaw<Array<{ id: string }>>`
            SELECT id FROM orders WHERE id = ${where.id}::uuid FOR NO KEY UPDATE`
        : await tx.$queryRaw<Array<{ id: string }>>`
            SELECT id FROM orders WHERE order_number = ${where.orderNumber} FOR NO KEY UPDATE`;
    if (!locked[0]) return null;
    return tx.order.findUnique({ where: { id: locked[0].id }, include: ORDER_INCLUDE });
  }

  /** Caller holds the order row lock (lockOrder) and checked that cancelling is allowed. */
  async release(tx: Tx, order: OrderRow, options: ReleaseOptions): Promise<void> {
    assertTransition(order.status, 'cancelled');
    const now = this.clock.now();
    await this.sessions.closeForRelease(tx, order.id, options.sessionStatus, now);

    const byVariant = new Map<string, number>();
    for (const item of order.items) {
      byVariant.set(item.variantId, (byVariant.get(item.variantId) ?? 0) + item.quantity);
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
          reason: options.inventoryReason,
          orderId: order.id,
          createdAt: now,
        },
      });
    }

    await this.coupons.release(tx, order.id);
    await tx.order.update({
      where: { id: order.id },
      data: {
        status: 'cancelled',
        paymentStatus:
          order.paymentStatus === 'pending' || order.paymentStatus === 'failed'
            ? 'failed'
            : order.paymentStatus,
        paymentDueAt: null,
        cancelledAt: now,
        cancelledReason: options.reason,
        updatedAt: now,
      },
    });
    await tx.orderStatusEvent.create({
      data: {
        orderId: order.id,
        status: 'cancelled',
        note: options.note,
        actorType: options.actor,
        adminUserId: options.adminUserId ?? null,
        createdAt: now,
      },
    });
    await recomputeProductAggregates(tx, sortedUnique(order.items.map((i) => i.productId)), {
      only: 'stock',
    });
  }

  transaction<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(work, { maxWait: 10_000, timeout: 20_000 });
  }
}
