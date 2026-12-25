import { Injectable } from '@nestjs/common';

import type { PaymentSession } from '../../contract/types/index.js';
import { InjectEnv } from '../../core/config/config.module.js';
import type { Env } from '../../core/config/env.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { type Clock, InjectClock } from '../../core/time/clock.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { recomputeProductAggregates } from '../catalog/product-aggregates.js';
import { CouponsService } from '../coupons/coupons.service.js';
import {
  type OpenedSession,
  PaymentSessionsService,
  type SessionCustomer,
} from '../payments/payment-sessions.service.js';
import { couponLockKeys, sortedUnique } from './order-locks.js';
import type { OrderRow } from './order-mappers.js';
import { assertTransition } from './order-state.js';

type Db = Prisma.TransactionClient | PrismaService;

/** A late payment can restore an order that expired at most this long ago. */
export const REVIVE_WINDOW_MS = 24 * 3600_000;

/** Frontend outcome pages a payment can end on. */
export const PAYMENT_OUTCOMES = ['success', 'failed', 'cancelled', 'processing'] as const;
export type PaymentOutcome = (typeof PAYMENT_OUTCOMES)[number];

/**
 * The orders-table side of online payments (orders own their table; payments live in
 * PaymentSessionsService). Callers hold the order row lock where noted.
 */
@Injectable()
export class OrderPaymentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sessions: PaymentSessionsService,
    private readonly coupons: CouponsService,
    @InjectEnv() private readonly env: Env,
    @InjectClock() private readonly clock: Clock,
  ) {}

  /**
   * Under the order row lock: the order's payment arrived (verified). pending → confirmed like
   * the mock ("Payment received"); the payment deadline no longer applies.
   */
  async applyPaid(tx: Prisma.TransactionClient, order: OrderRow, now: Date): Promise<void> {
    assertTransition(order.status, 'confirmed');
    await tx.order.update({
      where: { id: order.id },
      data: {
        paymentStatus: 'paid',
        status: 'confirmed',
        paymentDueAt: null,
        updatedAt: now,
        statusEvents: {
          create: {
            status: 'confirmed',
            note: 'Payment received',
            actorType: 'system',
            createdAt: now,
          },
        },
      },
    });
  }

  /**
   * Revive candidates: cancelled ONLY because the payment deadline passed, within 24 h. Orders
   * the customer or staff cancelled are never restored (their late money is refunded).
   */
  canRevive(
    order: Pick<OrderRow, 'status' | 'cancelledReason' | 'cancelledAt'>,
    now: Date,
  ): boolean {
    return (
      order.status === 'cancelled' &&
      order.cancelledReason === 'payment_expired' &&
      order.cancelledAt !== null &&
      now.getTime() - order.cancelledAt.getTime() <= REVIVE_WINDOW_MS
    );
  }

  /**
   * Advisory keys a revive needs (coupon per-customer / first-order), taken BEFORE the order
   * row lock (order-locks.ts). Built from immutable order fields, so an unlocked read is fine.
   */
  async reviveLockKeys(
    db: Db,
    order: Pick<OrderRow, 'couponId' | 'phone' | 'userId'>,
  ): Promise<string[]> {
    if (!order.couponId) return [];
    const coupon = await this.coupons.findById(db, order.couponId);
    return couponLockKeys(
      { id: order.couponId, firstOrderOnly: coupon?.firstOrderOnly ?? true },
      order.phone,
      order.userId,
    );
  }

  /**
   * Under the order and payment locks (+ reviveLockKeys): a verified late payment restores an
   * expired order — stock taken again (conditional, no oversell), coupon use claimed again
   * (usage limit, per-customer, first order). All or nothing (savepoint): false = nothing
   * changed, the caller refunds instead.
   */
  async revive(tx: Prisma.TransactionClient, order: OrderRow, now: Date): Promise<boolean> {
    await tx.$executeRawUnsafe('SAVEPOINT order_revive');
    try {
      if (await this.tryRevive(tx, order, now)) {
        await tx.$executeRawUnsafe('RELEASE SAVEPOINT order_revive');
        return true;
      }
    } catch (error) {
      await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT order_revive');
      throw error;
    }
    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT order_revive');
    return false;
  }

  private async tryRevive(
    tx: Prisma.TransactionClient,
    order: OrderRow,
    now: Date,
  ): Promise<boolean> {
    // Stock, variants in id order (lock order 4).
    const byVariant = new Map<string, number>();
    for (const item of order.items) {
      byVariant.set(item.variantId, (byVariant.get(item.variantId) ?? 0) + item.quantity);
    }
    for (const variantId of sortedUnique(byVariant.keys())) {
      const quantity = byVariant.get(variantId)!;
      const [row] = await tx.$queryRaw<Array<{ stock: number }>>`
        UPDATE product_variants SET stock = stock - ${quantity}, updated_at = ${now}
        WHERE id = ${variantId}::uuid AND stock >= ${quantity} AND deleted_at IS NULL
        RETURNING stock`;
      if (!row) return false;
      // Archived / unpublished / deleted since: not sold again (the payment is refunded).
      // Same check as order create, after the variant lock.
      const [live] = await tx.$queryRaw<Array<{ live: boolean }>>`
        SELECT (p.status = 'active' AND p.deleted_at IS NULL) AS live
        FROM product_variants v JOIN products p ON p.id = v.product_id
        WHERE v.id = ${variantId}::uuid`;
      if (!live?.live) return false;
      await tx.inventoryMovement.create({
        data: {
          variantId,
          delta: -quantity,
          stockAfter: row.stock,
          reason: 'payment_revived',
          orderId: order.id,
          createdAt: now,
        },
      });
    }

    // Coupon (lock order 5), re-checked like at order create.
    if (order.couponId) {
      const coupon = await this.coupons.findById(tx, order.couponId);
      if (!coupon?.isActive) return false;
      const customer = { phone: order.phone, userId: order.userId ?? undefined };
      if (
        coupon.perCustomerLimit !== null &&
        (await this.coupons.usedByCustomer(coupon.id, customer, tx)) >= coupon.perCustomerLimit
      ) {
        return false;
      }
      if (coupon.firstOrderOnly && (await this.hasOtherLiveOrder(tx, order))) return false;
      if (!(await this.coupons.claim(tx, coupon.id))) return false;
      await this.coupons.recordRedemption(tx, {
        couponId: coupon.id,
        orderId: order.id,
        userId: order.userId,
        phone: order.phone,
        discountAmount:
          order.itemDiscount + (coupon.type === 'free_shipping' ? order.shippingDiscount : 0),
      });
    }

    // Special system transition cancelled → confirmed (never available to anyone else).
    await tx.order.update({
      where: { id: order.id },
      data: {
        status: 'confirmed',
        paymentStatus: 'paid',
        paymentDueAt: null,
        cancelledAt: null,
        cancelledReason: null,
        updatedAt: now,
        statusEvents: {
          create: {
            status: 'confirmed',
            note: 'Payment received after expiry — order restored',
            actorType: 'system',
            createdAt: now,
          },
        },
      },
    });
    await recomputeProductAggregates(tx, sortedUnique(order.items.map((i) => i.productId)), {
      only: 'stock',
    });
    return true;
  }

  private async hasOtherLiveOrder(tx: Prisma.TransactionClient, order: OrderRow) {
    const or: Prisma.OrderWhereInput[] = [{ phone: order.phone }];
    if (order.userId) or.push({ userId: order.userId });
    const found = await tx.order.findFirst({
      where: { OR: or, status: { not: 'cancelled' }, id: { not: order.id } },
      select: { id: true },
    });
    return found !== null;
  }

  /**
   * Under the order lock: money arrived for an order that stays cancelled (a refund row is
   * pending). paymentStatus "paid" until staff process the refund ("refunded", B5b).
   */
  async markPaidWhileCancelled(tx: Prisma.TransactionClient, orderId: string, now: Date) {
    await tx.order.updateMany({
      where: { id: orderId, status: 'cancelled' },
      data: { paymentStatus: 'paid', updatedAt: now },
    });
  }

  /** A new session is being offered (create, replay, retry). Caller holds the order lock. */
  async setPending(tx: Prisma.TransactionClient, orderId: string, now: Date): Promise<void> {
    await tx.order.updateMany({
      where: { id: orderId, status: 'pending', paymentStatus: { not: 'paid' } },
      data: { paymentStatus: 'pending', updatedAt: now },
    });
  }

  /**
   * A session failed: the order shows "failed" only when no other session is still payable
   * (an old session's failure never hides a newer active one). Never touches a paid order.
   */
  async markFailedIfIdle(db: Db, orderId: string, now: Date): Promise<void> {
    if (await this.sessions.hasActiveSession(db, orderId, now)) return;
    await db.order.updateMany({
      where: { id: orderId, status: 'pending', paymentStatus: { in: ['pending', 'unpaid'] } },
      data: { paymentStatus: 'failed', updatedAt: now },
    });
  }

  customerOf(order: Pick<OrderRow, 'shippingAddress' | 'phone' | 'email'>): SessionCustomer {
    const address = (order.shippingAddress ?? {}) as { fullName?: unknown };
    return {
      name: typeof address.fullName === 'string' ? address.fullName : '',
      phone: order.phone,
      email: order.email,
    };
  }

  /**
   * After the commit: starts the gateway session. When the gateway fails the order stays (the
   * session is marked failed) and null is returned; see failedPageSession for order create.
   */
  async start(opened: OpenedSession, order: OrderRow): Promise<PaymentSession | null> {
    const started = await this.sessions.start(opened, this.customerOf(order));
    if (!started) await this.markFailedIfIdle(this.prisma, order.id, this.clock.now());
    return started;
  }

  /** Order create when the gateway failed: send the customer to the retry page instead. */
  failedPageSession(opened: OpenedSession, accessToken: string): PaymentSession {
    return {
      id: opened.sessionId,
      orderNumber: opened.orderNumber,
      method: opened.method,
      amount: opened.amount,
      redirectUrl: this.outcomeUrl('failed', accessToken),
      expiresAt: opened.expiresAt.toISOString(),
    };
  }

  /** The only place frontend outcome URLs are built: fixed origin, fixed path, optional token. */
  outcomeUrl(outcome: PaymentOutcome, accessToken: string | null): string {
    const url = new URL(`/payment/${outcome}`, this.env.FRONTEND_ORIGIN);
    if (accessToken) url.searchParams.set('token', accessToken);
    return url.toString();
  }
}
