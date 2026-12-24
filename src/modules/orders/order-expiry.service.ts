import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';

import { PrismaService } from '../../core/prisma/prisma.service.js';
import { JobHeartbeat } from '../../core/queue/job-heartbeat.js';
import { QueueService } from '../../core/queue/queue.service.js';
import { type Clock, InjectClock } from '../../core/time/clock.js';
import { IdempotencyService } from './idempotency.service.js';
import { OrderReleaseService } from './order-release.service.js';

export const ORDERS_QUEUE = 'orders';
/** The expiry job runs this long after the deadline (a payment finishing at the last second). */
export const EXPIRY_GRACE_MS = 2 * 60_000;
export const SWEEP_EVERY_MS = 5 * 60_000;
/** Scheduler id and heartbeat name of the periodic sweep (shown by /health/ready). */
export const SWEEP_JOB = 'orders-sweep';
const SWEEP_BATCH = 200;

/**
 * Unpaid online orders are cancelled after their payment deadline (stock and coupon returned):
 * a delayed BullMQ job per order, plus a sweep every 5 minutes as the safety net (Redis down
 * when the order was placed, lost jobs). Both are idempotent: expire() re-checks everything
 * under the order row lock. B4b: asks the gateway first, so a payment that did arrive wins.
 */
@Injectable()
export class OrderExpiryService implements OnModuleInit {
  private readonly logger = new Logger(OrderExpiryService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: QueueService,
    private readonly release: OrderReleaseService,
    private readonly idempotency: IdempotencyService,
    private readonly heartbeat: JobHeartbeat,
    @InjectClock() private readonly clock: Clock,
  ) {}

  async onModuleInit(): Promise<void> {
    this.queue.process(ORDERS_QUEUE, async (job) => {
      if (job.name === 'expire-order') await this.expire((job.data as { orderId: string }).orderId);
      if (job.name === 'sweep') await this.sweep();
    });
    await this.queue.repeat(ORDERS_QUEUE, SWEEP_JOB, SWEEP_EVERY_MS, 'sweep');
  }

  /** After the order commit. Never throws: the sweep catches what could not be scheduled. */
  async schedule(orderId: string, paymentDueAt: Date): Promise<void> {
    const delay = Math.max(
      0,
      paymentDueAt.getTime() + EXPIRY_GRACE_MS - this.clock.now().getTime(),
    );
    try {
      await this.queue.add(
        ORDERS_QUEUE,
        'expire-order',
        { orderId },
        {
          jobId: `expire-${orderId}`,
          delay,
          attempts: 5,
          backoff: { type: 'exponential', delay: 30_000 },
        },
      );
    } catch (error) {
      this.logger.warn(
        `Expiry job not scheduled (sweep will handle it): ${(error as Error).message}`,
      );
    }
  }

  /** The order got paid: its expiry job is no longer needed (expire() would skip it anyway). */
  async unschedule(orderId: string): Promise<void> {
    await this.queue.remove(ORDERS_QUEUE, `expire-${orderId}`);
  }

  /** true when the order was cancelled now. */
  async expire(orderId: string): Promise<boolean> {
    return this.release.transaction(async (tx) => {
      const order = await this.release.lockOrder(tx, { id: orderId });
      const now = this.clock.now();
      if (
        !order ||
        order.status !== 'pending' ||
        order.paymentMethod === 'cod' ||
        order.paymentStatus === 'paid' ||
        order.paymentStatus === 'refunded' ||
        !order.paymentDueAt ||
        order.paymentDueAt > now
      ) {
        return false;
      }
      await this.release.release(tx, order, {
        reason: 'payment_expired',
        note: 'Payment not completed in time',
        actor: 'system',
        inventoryReason: 'payment_expired',
        sessionStatus: 'expired',
      });
      return true;
    });
  }

  /** Expires every overdue order (past the grace period) and purges old idempotency keys. */
  async sweep(): Promise<number> {
    const cutoff = new Date(this.clock.now().getTime() - EXPIRY_GRACE_MS);
    const due = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM orders
      WHERE status = 'pending' AND payment_method <> 'cod'
        AND payment_status IN ('unpaid', 'pending', 'failed')
        AND payment_due_at <= ${cutoff}
      ORDER BY payment_due_at LIMIT ${SWEEP_BATCH}`;
    let expired = 0;
    for (const { id } of due) {
      try {
        if (await this.expire(id)) expired++;
      } catch (error) {
        this.logger.error(`Expiring order ${id} failed: ${(error as Error).message}`);
      }
    }
    await this.idempotency.purgeExpired();
    await this.heartbeat.record(SWEEP_JOB, this.clock.now());
    return expired;
  }
}
