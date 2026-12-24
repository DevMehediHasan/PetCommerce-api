import { Injectable, Logger } from '@nestjs/common';

import { PrismaService } from '../../core/prisma/prisma.service.js';
import { QueueService } from '../../core/queue/queue.service.js';
import { type Clock, InjectClock } from '../../core/time/clock.js';
import { OrderReleaseService } from './order-release.service.js';

export const ORDERS_QUEUE = 'orders';
/** The expiry job runs this long after the deadline (a payment finishing at the last second). */
export const EXPIRY_GRACE_MS = 2 * 60_000;

export interface ExpiryCandidate {
  id: string;
  status: string;
  paymentMethod: string;
  paymentStatus: string;
  paymentDueAt: Date | null;
}

/**
 * Orders side of unpaid-order expiry: the per-order delayed job, the list of overdue orders,
 * and the release itself (re-checked under the order row lock). Deciding WHEN to release —
 * after asking the gateway — is PaymentExpiryService (payments module), which also runs the
 * job worker and the sweep.
 */
@Injectable()
export class OrderExpiryService {
  private readonly logger = new Logger(OrderExpiryService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: QueueService,
    private readonly release: OrderReleaseService,
    @InjectClock() private readonly clock: Clock,
  ) {}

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

  /** The order got paid: its expiry job is no longer needed (expiry re-checks anyway). */
  async unschedule(orderId: string): Promise<void> {
    await this.queue.remove(ORDERS_QUEUE, `expire-${orderId}`);
  }

  candidate(orderId: string): Promise<ExpiryCandidate | null> {
    return this.prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        status: true,
        paymentMethod: true,
        paymentStatus: true,
        paymentDueAt: true,
      },
    });
  }

  /** Unpaid online orders whose deadline (+ grace) has passed, oldest first. */
  async overdue(cutoff: Date, limit: number): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM orders
      WHERE status = 'pending' AND payment_method <> 'cod'
        AND payment_status IN ('unpaid', 'pending', 'failed')
        AND payment_due_at <= ${cutoff}
      ORDER BY payment_due_at LIMIT ${limit}`;
    return rows.map((r) => r.id);
  }

  /** Releases the order if, under its row lock, it is still unpaid and overdue. */
  async expireNow(orderId: string): Promise<boolean> {
    return this.release.transaction(async (tx) => {
      const order = await this.release.lockOrder(tx, { id: orderId });
      if (!order || !isExpirable(order, this.clock.now())) return false;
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
}

/** Pending, online, not paid, deadline passed. */
export function isExpirable(order: ExpiryCandidate, now: Date): boolean {
  return (
    order.status === 'pending' &&
    order.paymentMethod !== 'cod' &&
    order.paymentStatus !== 'paid' &&
    order.paymentStatus !== 'refunded' &&
    order.paymentDueAt !== null &&
    order.paymentDueAt <= now
  );
}
