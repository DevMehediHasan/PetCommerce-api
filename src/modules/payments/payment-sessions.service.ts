import { Injectable, Logger, Module } from '@nestjs/common';

import type { PaymentSession } from '../../contract/types/index.js';
import { InjectEnv } from '../../core/config/config.module.js';
import type { Env } from '../../core/config/env.js';
import { API_PREFIX } from '../../core/http/api-prefix.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { randomToken } from '../../core/security/hashing.js';
import { type Clock, InjectClock } from '../../core/time/clock.js';
import type { Payment, Prisma } from '../../generated/prisma/client.js';
import { GatewayRegistry } from './gateway/gateway-registry.js';
import { MockGateway } from './gateway/mock.gateway.js';
import {
  gatewayCall,
  GATEWAY_TIMEOUTS,
  type OnlineMethod,
  type VerifiedPayment,
} from './gateway/payment-gateway.js';

type Db = Prisma.TransactionClient | PrismaService;

/** A gateway session lasts 15 minutes, never past the order's payment deadline. */
export const PAYMENT_SESSION_MINUTES = 15;
/** A customer may open at most this many payment sessions for one order. */
export const MAX_SESSIONS_PER_ORDER = 10;

export type ReviewReason =
  | 'txn_conflict'
  | 'amount_mismatch'
  | 'currency_mismatch'
  | 'session_mismatch'
  | 'duplicate_payment'
  | 'late_payment';

/** A session row written in the order transaction; the gateway is called after the commit. */
export interface OpenedSession {
  paymentId: string;
  sessionId: string;
  gateway: string;
  orderNumber: string;
  method: OnlineMethod;
  amount: number;
  expiresAt: Date;
}

export interface SessionCustomer {
  name: string;
  phone: string;
  email: string | null;
}

/**
 * Payment sessions (table payments) and gateway events (payment_events). Other modules use
 * this service, never the tables. Every database write that settles money runs under the
 * order row lock taken by the caller (see orders/order-locks.ts: order row → payment row).
 */
@Injectable()
export class PaymentSessionsService {
  private readonly logger = new Logger(PaymentSessionsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateways: GatewayRegistry,
    @InjectEnv() private readonly env: Env,
    @InjectClock() private readonly clock: Clock,
  ) {}

  /**
   * In the order transaction (caller holds the order row lock or just inserted the order):
   * supersedes the order's older pending sessions (only the newest is offered; a superseded
   * one that still gets paid at the gateway is settled anyway) and writes a new one.
   */
  async open(
    tx: Prisma.TransactionClient,
    order: {
      id: string;
      orderNumber: string;
      paymentMethod: OnlineMethod;
      total: number;
      paymentDueAt: Date | null;
    },
    now: Date,
  ): Promise<OpenedSession> {
    await tx.payment.updateMany({
      where: { orderId: order.id, status: 'pending' },
      data: { status: 'cancelled', updatedAt: now },
    });
    const gateway = this.gateways.forMethod(order.paymentMethod);
    const sessionId = `pay_${randomToken(16)}`;
    const limit = now.getTime() + PAYMENT_SESSION_MINUTES * 60_000;
    const expiresAt = new Date(Math.min(limit, order.paymentDueAt?.getTime() ?? limit));
    const row = await tx.payment.create({
      data: {
        orderId: order.id,
        method: order.paymentMethod,
        gateway: gateway.name,
        sessionId,
        amount: order.total,
        currency: 'BDT',
        status: 'pending',
        expiresAt,
        createdAt: now,
        updatedAt: now,
      },
    });
    return {
      paymentId: row.id,
      sessionId,
      gateway: gateway.name,
      orderNumber: order.orderNumber,
      method: order.paymentMethod,
      amount: order.total,
      expiresAt,
    };
  }

  /**
   * After the commit: asks the gateway for the session. null when the gateway failed — the
   * session is then marked failed (the order stays; the customer retries from the order page).
   */
  async start(session: OpenedSession, customer: SessionCustomer): Promise<PaymentSession | null> {
    const gateway = this.gateways.byName(session.gateway);
    const base = this.env.PUBLIC_API_URL ?? `/${API_PREFIX}`;
    try {
      const created = await gatewayCall(
        () =>
          gateway.createSession({
            sessionId: session.sessionId,
            orderNumber: session.orderNumber,
            amount: session.amount,
            currency: 'BDT',
            method: session.method,
            customer,
            returnUrl: `${base}/payments/return/${gateway.name}`,
            ipnUrl: `${base}/payments/ipn/${gateway.name}`,
            expiresAt: session.expiresAt,
          }),
        GATEWAY_TIMEOUTS.create,
      );
      if (created.gatewayRef) {
        await this.prisma.payment.update({
          where: { id: session.paymentId },
          data: { gatewayRef: created.gatewayRef },
        });
      }
      return {
        id: session.sessionId,
        orderNumber: session.orderNumber,
        method: session.method,
        amount: session.amount,
        redirectUrl: created.redirectUrl,
        expiresAt: session.expiresAt.toISOString(),
      };
    } catch (error) {
      this.logger.warn(
        `Gateway ${gateway.name} could not start session ${session.sessionId}: ${(error as Error).message}`,
      );
      await this.prisma.payment.updateMany({
        where: { id: session.paymentId, status: 'pending' },
        data: { status: 'failed', updatedAt: this.clock.now() },
      });
      return null;
    }
  }

  /** Server-to-server verification with the gateway that issued the session. */
  verify(payment: Pick<Payment, 'gateway' | 'sessionId' | 'gatewayRef'>, timeoutMs: number) {
    const gateway = this.gateways.byName(payment.gateway);
    return gatewayCall(
      () => gateway.verify({ sessionId: payment.sessionId, gatewayRef: payment.gatewayRef }),
      timeoutMs,
    );
  }

  findBySessionId(sessionId: string): Promise<Payment | null> {
    return this.prisma.payment.findUnique({ where: { sessionId } });
  }

  /** Caller holds the order row lock (lock order: order row → payment row). */
  async lock(tx: Prisma.TransactionClient, id: string): Promise<Payment> {
    await tx.$queryRaw`SELECT id FROM payments WHERE id = ${id}::uuid FOR UPDATE`;
    return tx.payment.findUniqueOrThrow({ where: { id } });
  }

  /** Recent sessions of an order that are not paid (retry/pay checks them first). */
  unpaidSessions(orderId: string, limit: number): Promise<Payment[]> {
    return this.prisma.payment.findMany({
      where: { orderId, status: { not: 'paid' } },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
  }

  countForOrder(db: Db, orderId: string): Promise<number> {
    return db.payment.count({ where: { orderId } });
  }

  /** A session the customer can still pay (pending and not expired). */
  async hasActiveSession(db: Db, orderId: string, now: Date): Promise<boolean> {
    const found = await db.payment.findFirst({
      where: { orderId, status: 'pending', expiresAt: { gt: now } },
      select: { id: true },
    });
    return found !== null;
  }

  /** Another payment already owns this gateway transaction id. */
  async txnOwner(db: Db, gatewayTxnId: string, paymentId: string): Promise<string | null> {
    const other = await db.payment.findFirst({
      where: { gatewayTxnId, id: { not: paymentId } },
      select: { id: true },
    });
    return other?.id ?? null;
  }

  markPaid(tx: Prisma.TransactionClient, id: string, verified: VerifiedPayment, now: Date) {
    return tx.payment.update({
      where: { id },
      data: {
        status: 'paid',
        gatewayTxnId: verified.gatewayTxnId ?? null,
        capturedAmount: verified.amount,
        capturedCurrency: verified.currency,
        paidAt: verified.paidAt ?? now,
        updatedAt: now,
      },
    });
  }

  /** failed / cancelled from the gateway. Never applied to a paid payment (caller checked). */
  markClosed(tx: Prisma.TransactionClient, id: string, status: 'failed' | 'cancelled', now: Date) {
    return tx.payment.update({ where: { id }, data: { status, updatedAt: now } });
  }

  /** Money that cannot be accepted automatically: kept on record for staff, never lost. */
  markReview(
    db: Db,
    id: string,
    reason: ReviewReason,
    verified: VerifiedPayment | null,
    now: Date,
  ) {
    return db.payment.update({
      where: { id },
      data: {
        reviewReason: reason,
        ...(verified
          ? { capturedAmount: verified.amount, capturedCurrency: verified.currency }
          : {}),
        updatedAt: now,
      },
    });
  }

  /** The order is paid: its other pending sessions stop being offered. */
  cancelOthers(tx: Prisma.TransactionClient, orderId: string, exceptId: string, now: Date) {
    return tx.payment.updateMany({
      where: { orderId, status: 'pending', id: { not: exceptId } },
      data: { status: 'cancelled', updatedAt: now },
    });
  }

  /** Gateway traffic log (payment_events). Duplicates (same dedupe key) are kept once. */
  async recordEvent(event: {
    paymentId: string | null;
    orderId: string | null;
    gateway: string;
    type: 'ipn' | 'redirect' | 'verify';
    dedupeKey: string;
    raw: unknown;
    signatureValid: boolean | null;
  }): Promise<void> {
    await this.prisma.paymentEvent
      .createMany({
        data: [
          {
            paymentId: event.paymentId,
            orderId: event.orderId,
            gateway: event.gateway,
            eventType: event.type,
            dedupeKey: `${event.gateway}:${event.type}:${event.dedupeKey}`.slice(0, 500),
            raw: event.raw ?? {},
            signatureValid: event.signatureValid,
            processedAt: this.clock.now(),
            createdAt: this.clock.now(),
          },
        ],
        skipDuplicates: true,
      })
      .catch((error: Error) => this.logger.warn(`Payment event not stored: ${error.message}`));
  }
}

/** Gateways + payment sessions. No dependency on orders (orders use it inside their tx). */
@Module({
  providers: [MockGateway, GatewayRegistry, PaymentSessionsService],
  exports: [MockGateway, GatewayRegistry, PaymentSessionsService],
})
export class PaymentGatewaysModule {}
