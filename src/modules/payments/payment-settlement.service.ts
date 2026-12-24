import { Injectable, Logger } from '@nestjs/common';

import { type Clock, InjectClock } from '../../core/time/clock.js';
import type { Payment, Prisma } from '../../generated/prisma/client.js';
import { CartService } from '../cart/cart.service.js';
import { OrderExpiryService } from '../orders/order-expiry.service.js';
import type { OrderRow } from '../orders/order-mappers.js';
import { OrderPaymentsService } from '../orders/order-payments.service.js';
import { OrderReleaseService } from '../orders/order-release.service.js';
import { GATEWAY_TIMEOUTS, type VerifiedPayment } from './gateway/payment-gateway.js';
import { PaymentSessionsService, type ReviewReason } from './payment-sessions.service.js';

export type SettleSource = 'ipn' | 'return' | 'retry';

export type SettleResult =
  | { kind: 'not_found' }
  | { kind: 'paid'; payment: Payment; order: OrderRow; first: boolean }
  | { kind: 'failed' | 'cancelled' | 'pending'; payment: Payment; order: OrderRow }
  | { kind: 'review'; payment: Payment; order: OrderRow; reason: ReviewReason };

const isUniqueViolation = (error: unknown) =>
  typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'P2002';

/**
 * The ONE place a payment result is applied (IPN, return, retry; B4b-2: expiry and
 * reconciliation). The status comes only from the gateway's server-side verify, never from
 * the callback. Under the order row lock, then the payment row lock, it re-reads the payment:
 * a payment already paid is a no-op, so duplicate IPNs and an IPN racing the return settle
 * exactly once. Payment states only move up: failed/cancelled → paid is allowed, paid never
 * goes back.
 */
@Injectable()
export class PaymentSettlementService {
  private readonly logger = new Logger(PaymentSettlementService.name);

  constructor(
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

    let result: SettleResult;
    try {
      result = await this.release.transaction((tx) => this.apply(tx, payment, verified));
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

    if (result.kind === 'review') {
      this.logger.error(
        `Payment needs manual review (${result.reason}): order ${result.order.orderNumber}, session ${sessionId}`,
      );
    }
    if (result.kind === 'paid' && result.first) await this.afterPaid(result.order);
    return result;
  }

  private async apply(
    tx: Prisma.TransactionClient,
    { id: paymentId, orderId }: Pick<Payment, 'id' | 'orderId'>,
    verified: VerifiedPayment,
  ): Promise<SettleResult> {
    const now = this.clock.now();
    // Lock order: order row → payment row (orders/order-locks.ts). orderId never changes.
    const order = (await this.release.lockOrder(tx, { id: orderId }))!;
    const payment = await this.sessions.lock(tx, paymentId);
    if (payment.status === 'paid') return { kind: 'paid', payment, order, first: false };

    const review = async (reason: ReviewReason): Promise<SettleResult> => ({
      kind: 'review',
      payment: await this.sessions.markReview(tx, payment.id, reason, verified, now),
      order,
      reason,
    });

    if (verified.sessionId !== payment.sessionId) return review('session_mismatch');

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
      await this.sessions.markClosed(tx, payment.id, 'failed', now);
      await this.orderPayments.markFailedIfIdle(tx, order.id, now);
      return review('amount_mismatch');
    }

    const paid = await this.sessions.markPaid(tx, payment.id, verified, now);
    if (order.status === 'pending' && order.paymentStatus !== 'paid') {
      await this.orderPayments.applyPaid(tx, order, now);
      await this.sessions.cancelOthers(tx, order.id, payment.id, now);
      const fresh = (await this.release.lockOrder(tx, { id: order.id }))!;
      return { kind: 'paid', payment: paid, order: fresh, first: true };
    }
    // Money arrived for an order that is already paid (another session) or no longer open.
    // Kept on record for staff; B4b-2 adds the automatic refund / revive.
    const reason: ReviewReason =
      order.paymentStatus === 'paid' ? 'duplicate_payment' : 'late_payment';
    return {
      kind: 'review',
      payment: await this.sessions.markReview(tx, payment.id, reason, verified, now),
      order,
      reason,
    };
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
