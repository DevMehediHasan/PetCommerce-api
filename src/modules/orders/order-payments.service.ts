import { Injectable } from '@nestjs/common';

import type { PaymentSession } from '../../contract/types/index.js';
import { InjectEnv } from '../../core/config/config.module.js';
import type { Env } from '../../core/config/env.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { type Clock, InjectClock } from '../../core/time/clock.js';
import type { Prisma } from '../../generated/prisma/client.js';
import {
  type OpenedSession,
  PaymentSessionsService,
  type SessionCustomer,
} from '../payments/payment-sessions.service.js';
import type { OrderRow } from './order-mappers.js';
import { assertTransition } from './order-state.js';

type Db = Prisma.TransactionClient | PrismaService;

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
