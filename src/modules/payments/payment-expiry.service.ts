import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';

import { JobHeartbeat } from '../../core/queue/job-heartbeat.js';
import { QueueService } from '../../core/queue/queue.service.js';
import { type Clock, InjectClock } from '../../core/time/clock.js';
import { IdempotencyService } from '../orders/idempotency.service.js';
import {
  EXPIRY_GRACE_MS,
  isExpirable,
  ORDERS_QUEUE,
  OrderExpiryService,
} from '../orders/order-expiry.service.js';
import { GATEWAY_TIMEOUTS, GatewayUnavailableError } from './gateway/payment-gateway.js';
import { PaymentSettlementService } from './payment-settlement.service.js';
import { PaymentSessionsService } from './payment-sessions.service.js';
import { PaymentReconciliationService, RECONCILE_JOB } from './payment-reconciliation.service.js';
import {
  REFUND_RECONCILE_JOB,
  RefundProcessingService,
} from './refunds/refund-processing.service.js';

export const SWEEP_EVERY_MS = 5 * 60_000;
/** Refunds left processing (lost gateway answer, crash) are checked this often. */
export const REFUND_RECONCILE_EVERY_MS = 60_000;
/** Scheduler id and heartbeat name of the periodic sweep (shown by /health/ready). */
export const SWEEP_JOB = 'orders-sweep';
const SWEEP_BATCH = 200;
/**
 * Hard limit: past deadline + 2 h an order is expired even if the gateway still cannot be
 * asked (stock cannot stay held forever). A payment that arrives after that is a late payment
 * (reconciliation / IPN → revive or refund).
 */
export const EXPIRY_VERIFY_LIMIT_MS = 2 * 3600_000;

export type ExpireOutcome = 'expired' | 'paid' | 'not_due' | 'gateway_unavailable';

/**
 * Expiry of unpaid online orders, payment side: before releasing an order, every session the
 * gateway has not answered finally for (superseded ones included) is verified OUTSIDE any
 * lock; a paid one is settled instead. Then the release re-checks under the order row lock, so
 * a payment settled in between always wins. Also runs the job worker (expiry jobs, sweep,
 * reconciliation) for the orders queue.
 */
@Injectable()
export class PaymentExpiryService implements OnModuleInit {
  private readonly logger = new Logger(PaymentExpiryService.name);

  constructor(
    private readonly orders: OrderExpiryService,
    private readonly sessions: PaymentSessionsService,
    private readonly settlement: PaymentSettlementService,
    private readonly reconciliation: PaymentReconciliationService,
    private readonly refunds: RefundProcessingService,
    private readonly idempotency: IdempotencyService,
    private readonly queue: QueueService,
    private readonly heartbeat: JobHeartbeat,
    @InjectClock() private readonly clock: Clock,
  ) {}

  async onModuleInit(): Promise<void> {
    this.queue.process(ORDERS_QUEUE, async (job) => {
      if (job.name === 'expire-order') {
        const outcome = await this.expire((job.data as { orderId: string }).orderId);
        // Thrown → BullMQ retries with backoff; the sweep keeps trying after that.
        if (outcome === 'gateway_unavailable') throw new Error('gateway unavailable, retrying');
      }
      if (job.name === 'sweep') await this.sweep();
      if (job.name === 'reconcile') await this.reconciliation.run();
      if (job.name === 'refund-reconcile') await this.refunds.reconcile();
    });
    await this.queue.repeat(ORDERS_QUEUE, SWEEP_JOB, SWEEP_EVERY_MS, 'sweep');
    await this.queue.repeat(ORDERS_QUEUE, RECONCILE_JOB, SWEEP_EVERY_MS, 'reconcile');
    await this.queue.repeat(
      ORDERS_QUEUE,
      REFUND_RECONCILE_JOB,
      REFUND_RECONCILE_EVERY_MS,
      'refund-reconcile',
    );
  }

  async expire(orderId: string): Promise<ExpireOutcome> {
    const order = await this.orders.candidate(orderId);
    const now = this.clock.now();
    if (!order || !isExpirable(order, now)) return 'not_due';

    if (now.getTime() < order.paymentDueAt!.getTime() + EXPIRY_VERIFY_LIMIT_MS) {
      try {
        for (const session of await this.sessions.nonFinalForOrder(order.id)) {
          const verified = await this.sessions.verify(session, GATEWAY_TIMEOUTS.verify);
          const result = await this.settlement.settle(session.sessionId, 'expiry', verified);
          if (result.kind === 'paid') return 'paid';
        }
      } catch (error) {
        if (!(error instanceof GatewayUnavailableError)) throw error;
        this.logger.warn(`Order ${orderId} not expired yet, gateway unavailable: ${error.message}`);
        return 'gateway_unavailable';
      }
    } else {
      this.logger.error(`Order ${orderId} expired without gateway verification (hard limit)`);
    }
    return (await this.orders.expireNow(order.id)) ? 'expired' : 'not_due';
  }

  /** Every overdue order (past deadline + grace); the safety net for lost or failed jobs. */
  async sweep(): Promise<number> {
    const cutoff = new Date(this.clock.now().getTime() - EXPIRY_GRACE_MS);
    let expired = 0;
    for (const id of await this.orders.overdue(cutoff, SWEEP_BATCH)) {
      try {
        if ((await this.expire(id)) === 'expired') expired++;
      } catch (error) {
        this.logger.error(`Expiring order ${id} failed: ${(error as Error).message}`);
      }
    }
    await this.idempotency.purgeExpired();
    await this.heartbeat.record(SWEEP_JOB, this.clock.now());
    return expired;
  }
}
