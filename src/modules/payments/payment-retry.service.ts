import { Injectable, Logger } from '@nestjs/common';

import type { PaymentSession } from '../../contract/types/index.js';
import { AppException } from '../../core/errors/app-exception.js';
import { ErrorCode } from '../../core/errors/error-codes.js';
import { RateLimitService } from '../../core/rate-limit/rate-limit.service.js';
import { type Clock, InjectClock } from '../../core/time/clock.js';
import type { OrderRow } from '../orders/order-mappers.js';
import { OrderPaymentsService } from '../orders/order-payments.service.js';
import { OrderReleaseService } from '../orders/order-release.service.js';
import { GATEWAY_TIMEOUTS } from './gateway/payment-gateway.js';
import { PaymentSettlementService } from './payment-settlement.service.js';
import {
  MAX_SESSIONS_PER_ORDER,
  type OpenedSession,
  PaymentSessionsService,
} from './payment-sessions.service.js';

/** New payment sessions per order (on top of the per-IP route limit). */
export const RETRY_PER_ORDER = { name: 'payment-retry-order', limit: 10, windowSeconds: 600 };
/** Old sessions checked with the gateway before a new one is opened. */
const CHECK_PREVIOUS = 5;

const alreadyPaid = () =>
  new AppException(409, ErrorCode.ALREADY_PAID, 'This order is already paid.');

/** POST /payments/retry and POST /me/orders/:orderNumber/pay — a new session, same order. */
@Injectable()
export class PaymentRetryService {
  private readonly logger = new Logger(PaymentRetryService.name);

  constructor(
    private readonly sessions: PaymentSessionsService,
    private readonly settlement: PaymentSettlementService,
    private readonly release: OrderReleaseService,
    private readonly orderPayments: OrderPaymentsService,
    private readonly limits: RateLimitService,
    @InjectClock() private readonly clock: Clock,
  ) {}

  async retry(order: OrderRow): Promise<PaymentSession> {
    this.assertPayable(order);
    const allowed = await this.limits
      .hit(RETRY_PER_ORDER.name, order.id, RETRY_PER_ORDER.limit, RETRY_PER_ORDER.windowSeconds)
      .then((r) => r.allowed)
      .catch(() => true); // fail-open: the session cap below still bounds it
    if (!allowed) throw tooManyAttempts();

    // A payment may have reached an older session without its IPN: ask the gateway first.
    await this.settlePaidPrevious(order.id);

    const opened = await this.release.transaction(async (tx): Promise<OpenedSession> => {
      const locked = (await this.release.lockOrder(tx, { id: order.id }))!;
      this.assertPayable(locked);
      if ((await this.sessions.countForOrder(tx, locked.id)) >= MAX_SESSIONS_PER_ORDER) {
        throw tooManyAttempts();
      }
      const now = this.clock.now();
      if (locked.paymentMethod === 'cod') throw new Error('unreachable');
      const session = await this.sessions.open(
        tx,
        { ...locked, paymentMethod: locked.paymentMethod },
        now,
      );
      await this.orderPayments.setPending(tx, locked.id, now);
      return session;
    });

    const started = await this.orderPayments.start(opened, order);
    if (!started) {
      throw new AppException(
        503,
        ErrorCode.SERVICE_UNAVAILABLE,
        'Online payment is temporarily unavailable. Please try again in a few minutes.',
      );
    }
    return started;
  }

  /**
   * Verifies the order's recent unpaid sessions (short timeout, in parallel). A paid one is
   * settled and the retry answers ALREADY_PAID. If the gateway cannot be asked, the retry goes
   * ahead: blocking payment while verify is down would stop all sales, and money that still
   * reaches an old session is settled later (IPN, reconciliation) — a second payment is kept
   * on record for a refund, never lost.
   */
  private async settlePaidPrevious(orderId: string): Promise<void> {
    const previous = await this.sessions.unpaidSessions(orderId, CHECK_PREVIOUS);
    const checks = await Promise.allSettled(
      previous.map(async (payment) => ({
        payment,
        verified: await this.sessions.verify(payment, GATEWAY_TIMEOUTS.quickVerify),
      })),
    );
    for (const check of checks) {
      if (check.status === 'rejected') {
        this.logger.warn(`Retry: could not verify an older session: ${String(check.reason)}`);
        continue;
      }
      const { payment, verified } = check.value;
      if (verified.status !== 'paid') continue;
      const result = await this.settlement.settle(payment.sessionId, 'retry', verified);
      if (
        result.kind === 'paid' ||
        result.kind === 'revived' ||
        (result.kind === 'refund' && result.reason === 'duplicate_payment')
      ) {
        throw alreadyPaid();
      }
    }
  }

  private assertPayable(order: OrderRow): void {
    if (order.paymentMethod === 'cod') {
      throw new AppException(
        409,
        ErrorCode.PAYMENT_NOT_REQUIRED,
        'This order is paid on delivery.',
      );
    }
    if (order.paymentStatus === 'paid') throw alreadyPaid();
    const overdue = order.paymentDueAt !== null && order.paymentDueAt <= this.clock.now();
    if (order.status !== 'pending' || overdue) {
      throw new AppException(
        409,
        ErrorCode.ORDER_CANCELLED,
        'This order was cancelled. Please place a new order.',
      );
    }
  }
}

function tooManyAttempts() {
  return new AppException(
    429,
    ErrorCode.RATE_LIMITED,
    'Too many payment attempts. Please try again in a few minutes.',
  );
}
