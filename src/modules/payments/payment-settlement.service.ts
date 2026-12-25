import { Injectable, Logger } from '@nestjs/common';

import { PrismaService } from '../../core/prisma/prisma.service.js';
import { type Clock, InjectClock } from '../../core/time/clock.js';
import type { Payment, Prisma } from '../../generated/prisma/client.js';
import { CartService } from '../cart/cart.service.js';
import { OrderExpiryService } from '../orders/order-expiry.service.js';
import type { OrderRow } from '../orders/order-mappers.js';
import { OrderPaymentsService } from '../orders/order-payments.service.js';
import { lockKeys } from '../orders/order-locks.js';
import { OrderReleaseService } from '../orders/order-release.service.js';
import { GATEWAY_TIMEOUTS, type VerifiedPayment } from './gateway/payment-gateway.js';
import {
  type AutoRefundReason,
  PaymentSessionsService,
  type ReviewReason,
} from './payment-sessions.service.js';

export type SettleSource = 'ipn' | 'return' | 'retry' | 'expiry' | 'reconcile';

export type SettleResult =
  | { kind: 'not_found' }
  | { kind: 'paid'; payment: Payment; order: OrderRow; first: boolean }
  | { kind: 'revived'; payment: Payment; order: OrderRow }
  | { kind: 'refund'; payment: Payment; order: OrderRow; reason: AutoRefundReason }
  | { kind: 'failed' | 'cancelled' | 'pending'; payment: Payment; order: OrderRow }
  | { kind: 'review'; payment: Payment; order: OrderRow; reason: ReviewReason };

const isUniqueViolation = (error: unknown) =>
  typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'P2002';

/**
 * The ONE place a payment result is applied (IPN, return, retry, expiry, reconciliation). The
 * status comes only from the gateway's server-side verify, never from the callback.
 *
 * Locks (orders/order-locks.ts): coupon advisory keys (a revive may re-claim the coupon) →
 * order row → payment row → variants → coupon → products. Under them the payment is re-read:
 * already paid = no-op, so duplicate IPNs, IPN vs return, and overlapping reconciliation runs
 * settle exactly once. Payment states only move up: failed/cancelled → paid, never back.
 *
 * Verified paid, and the order …
 *   pending, unpaid           → order paid + confirmed
 *   already paid              → pending refund (duplicate_payment)
 *   expired ≤ 24 h ago        → revived (stock + coupon again, all or nothing), else refund
 *   cancelled otherwise       → pending refund (late_payment); order stays cancelled, "paid"
 * Amount differs → refund of what was captured (amount_mismatch). Currency, session or txn-id
 * mismatch → manual review only (payments.review_reason), no automatic refund.
 */
@Injectable()
export class PaymentSettlementService {
  private readonly logger = new Logger(PaymentSettlementService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly sessions: PaymentSessionsService,
    private readonly release: OrderReleaseService,
    private readonly orderPayments: OrderPaymentsService,
    private readonly expiry: OrderExpiryService,
    private readonly cart: CartService,
    @InjectClock() private readonly clock: Clock,
  ) {}

  /** Throws GatewayUnavailableError when the gateway cannot be asked (nothing changes). */
  async settle(
    sessionId: string,
    source: SettleSource,
    preVerified?: VerifiedPayment,
  ): Promise<SettleResult> {
    const payment = await this.sessions.findBySessionId(sessionId);
    if (!payment) return { kind: 'not_found' };
    const verified = preVerified ?? (await this.sessions.verify(payment, GATEWAY_TIMEOUTS.verify));
    await this.sessions.recordEvent({
      paymentId: payment.id,
      orderId: payment.orderId,
      gateway: payment.gateway,
      type: 'verify',
      dedupeKey: `${sessionId}:${verified.status}:${verified.gatewayTxnId ?? ''}:${source}`,
      raw: verified.raw,
      signatureValid: null,
    });

    // Immutable order fields: safe to read unlocked; the keys are taken before the order row.
    const keys =
      verified.status === 'paid'
        ? await this.orderPayments.reviveLockKeys(
            this.prisma,
            await this.prisma.order.findUniqueOrThrow({
              where: { id: payment.orderId },
              select: { couponId: true, phone: true, userId: true },
            }),
          )
        : [];

    let result: SettleResult;
    try {
      result = await this.release.transaction(async (tx) => {
        await lockKeys(tx, keys);
        return this.apply(tx, payment, verified);
      });
    } catch (error) {
      // Two payments claiming one gateway transaction at the same moment: the unique index
      // stopped the second; it is never marked paid.
      if (!isUniqueViolation(error)) throw error;
      result = await this.release.transaction(async (tx) => {
        const order = (await this.release.lockOrder(tx, { id: payment.orderId }))!;
        const locked = await this.sessions.lock(tx, payment.id);
        if (locked.status === 'paid') return { kind: 'paid', payment: locked, order, first: false };
        const marked = await this.sessions.markReview(
          tx,
          payment.id,
          'txn_conflict',
          verified,
          this.clock.now(),
        );
        return { kind: 'review', payment: marked, order, reason: 'txn_conflict' };
      });
    }

    const where = `order ${'order' in result ? result.order.orderNumber : '?'}, session ${sessionId}`;
    if (result.kind === 'review') {
      this.logger.error(`Payment needs manual review (${result.reason}): ${where}`);
    }
    if (result.kind === 'refund') {
      this.logger.warn(`Payment to refund (${result.reason}), refund row pending: ${where}`);
    }
    if ((result.kind === 'paid' && result.first) || result.kind === 'revived') {
      await this.afterPaid(result.order);
    }
    return result;
  }

  /**
   * Staff accepted a payment under review (session mismatch) for its order: the SAME settle
   * path as a gateway result, with the session check waived. `onLocked` runs first under the
   * order and payment locks (resolution check + record); a result that is not a settlement
   * (another review) is returned so the caller can roll back by throwing.
   */
  async applyReviewed(
    payment: Pick<Payment, 'id' | 'orderId' | 'sessionId'>,
    verified: VerifiedPayment,
    onLocked: (tx: Prisma.TransactionClient, locked: Payment) => Promise<void>,
    onResult: (tx: Prisma.TransactionClient, result: SettleResult) => Promise<void>,
  ): Promise<SettleResult> {
    const keys = await this.orderPayments.reviveLockKeys(
      this.prisma,
      await this.prisma.order.findUniqueOrThrow({
        where: { id: payment.orderId },
        select: { couponId: true, phone: true, userId: true },
      }),
    );
    const result = await this.release.transaction(async (tx) => {
      await lockKeys(tx, keys);
      await this.release.lockOrder(tx, { id: payment.orderId });
      await onLocked(tx, await this.sessions.lock(tx, payment.id));
      const applied = await this.apply(tx, payment, verified, { trustSession: true });
      await onResult(tx, applied); // may throw to roll back
      return applied;
    });
    if (result.kind === 'refund') {
      this.logger.warn(`Reviewed payment to refund (${result.reason}): payment ${payment.id}`);
    }
    if ((result.kind === 'paid' && result.first) || result.kind === 'revived') {
      await this.afterPaid(result.order);
    }
    return result;
  }

  private async apply(
    tx: Prisma.TransactionClient,
    { id: paymentId, orderId }: Pick<Payment, 'id' | 'orderId'>,
    verified: VerifiedPayment,
    options: { trustSession?: boolean } = {},
  ): Promise<SettleResult> {
    const now = this.clock.now();
    // order row → payment row (orderId never changes).
    const order = (await this.release.lockOrder(tx, { id: orderId }))!;
    const payment = await this.sessions.lock(tx, paymentId);
    await this.sessions.noteVerified(tx, payment.id, verified, now);
    if (payment.status === 'paid') return { kind: 'paid', payment, order, first: false };

    const review = async (reason: ReviewReason): Promise<SettleResult> => ({
      kind: 'review',
      payment: await this.sessions.markReview(tx, payment.id, reason, verified, now),
      order,
      reason,
    });

    if (!options.trustSession && verified.sessionId !== payment.sessionId) {
      return review('session_mismatch');
    }

    switch (verified.status) {
      case 'pending':
      case 'not_found':
        return { kind: 'pending', payment, order };
      case 'failed':
      case 'cancelled': {
        const closed = await this.sessions.markClosed(tx, payment.id, verified.status, now);
        // An old session failing never marks the order failed while a newer one is payable.
        await this.orderPayments.markFailedIfIdle(tx, order.id, now);
        return { kind: verified.status, payment: closed, order };
      }
      case 'paid':
        break;
    }

    if (
      verified.gatewayTxnId &&
      (await this.sessions.txnOwner(tx, verified.gatewayTxnId, payment.id))
    ) {
      return review('txn_conflict');
    }
    if (verified.currency !== payment.currency) return review('currency_mismatch');
    if (verified.amount !== payment.amount) {
      // Money was taken, but not the order's amount: not accepted, refunded in full.
      const captured = await this.sessions.recordCapture(tx, payment.id, verified, 'failed', now);
      await this.sessions.createAutoRefund(tx, captured, 'amount_mismatch', now);
      await this.orderPayments.markFailedIfIdle(tx, order.id, now);
      return { kind: 'refund', payment: captured, order, reason: 'amount_mismatch' };
    }

    const paid = await this.sessions.markPaid(tx, payment.id, verified, now);
    const refund = async (reason: AutoRefundReason): Promise<SettleResult> => {
      await this.sessions.createAutoRefund(tx, paid, reason, now);
      return { kind: 'refund', payment: paid, order, reason };
    };

    if (order.status === 'pending' && order.paymentStatus !== 'paid') {
      await this.orderPayments.applyPaid(tx, order, now);
      await this.sessions.cancelOthers(tx, order.id, payment.id, now);
      const fresh = (await this.release.lockOrder(tx, { id: order.id }))!;
      return { kind: 'paid', payment: paid, order: fresh, first: true };
    }
    if (order.paymentStatus === 'paid') return refund('duplicate_payment');

    // The order is cancelled and unpaid: a late payment.
    if (
      this.orderPayments.canRevive(order, now) &&
      (await this.orderPayments.revive(tx, order, now))
    ) {
      await this.sessions.cancelOthers(tx, order.id, payment.id, now);
      const fresh = (await this.release.lockOrder(tx, { id: order.id }))!;
      return { kind: 'revived', payment: paid, order: fresh };
    }
    await this.orderPayments.markPaidWhileCancelled(tx, order.id, now);
    return refund('late_payment');
  }

  /** After the commit, best effort: nothing here can undo the payment. */
  private async afterPaid(order: OrderRow): Promise<void> {
    await this.expiry.unschedule(order.id);
    if (order.source === 'cart' && order.userId) {
      await this.cart
        .removeOrdered(
          order.userId,
          order.items.map((i) => ({ variantId: i.variantId, quantity: i.quantity })),
        )
        .catch((error: Error) => this.logger.warn(`Saved cart not updated: ${error.message}`));
    }
  }
}
