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

/**
 * payments.review_reason — money staff must look at by hand (no automatic refund: the money
 * may not be ours to send back, or not in our currency). Cases with a known refund get a
 * pending refunds row instead and keep review_reason NULL.
 */
export type ReviewReason = 'txn_conflict' | 'currency_mismatch' | 'session_mismatch';

/** refunds.reason of the automatic refunds (at most one per payment: refunds_auto_payment_key). */
export type AutoRefundReason = 'duplicate_payment' | 'late_payment' | 'amount_mismatch';

/** Reconciliation re-checks a session at most this often, for this long after it opened. */
export const RECONCILE_EVERY_MS = 10 * 60_000;
export const RECONCILE_WINDOW_MS = 24 * 3600_000;

const FINAL_GATEWAY_STATUSES = new Set(['paid', 'failed', 'cancelled']);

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
    await tx.$queryRaw`SELECT id FROM payments WHERE id = ${id}::uuid FOR NO KEY UPDATE`;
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

  /** Under the payment lock: when we last asked the gateway, and whether its answer is final. */
  noteVerified(tx: Prisma.TransactionClient, id: string, verified: VerifiedPayment, now: Date) {
    return tx.payment.update({
      where: { id },
      data: {
        lastVerifiedAt: now,
        ...(FINAL_GATEWAY_STATUSES.has(verified.status) ? { gatewayFinalAt: now } : {}),
      },
    });
  }

  /** Order cancel/expiry (caller holds the order lock): open sessions stop being offered. */
  closeForRelease(
    tx: Prisma.TransactionClient,
    orderId: string,
    status: 'cancelled' | 'expired',
    now: Date,
  ) {
    return tx.payment.updateMany({
      where: { orderId, status: 'pending' },
      data: { status, updatedAt: now },
    });
  }

  /** Sessions of an order the gateway has not given a final answer for (superseded included). */
  nonFinalForOrder(orderId: string): Promise<Payment[]> {
    return this.prisma.payment.findMany({
      where: { orderId, gatewayFinalAt: null, status: { not: 'paid' } },
      orderBy: { createdAt: 'asc' },
    });
  }

  /**
   * Reconciliation batch: non-final sessions opened in the last 24 h that nobody is paying right
   * now (superseded, cancelled, expired, or past their own expiry), not checked in the last
   * 10 minutes. Claimed with FOR NO KEY UPDATE SKIP LOCKED + last_verified_at bump, so overlapping
   * runs (several instances, a slow run) take different sessions.
   */
  async claimForReconciliation(now: Date, limit: number): Promise<Payment[]> {
    const since = new Date(now.getTime() - RECONCILE_WINDOW_MS);
    const staleBefore = new Date(now.getTime() - RECONCILE_EVERY_MS);
    const claimed = await this.prisma.$queryRaw<Array<{ id: string }>>`
      UPDATE payments SET last_verified_at = ${now}
      WHERE id IN (
        SELECT id FROM payments
        WHERE gateway_final_at IS NULL AND status <> 'paid' AND created_at >= ${since}
          AND (status <> 'pending' OR expires_at <= ${now})
          AND (last_verified_at IS NULL OR last_verified_at < ${staleBefore})
        ORDER BY last_verified_at NULLS FIRST, created_at
        LIMIT ${limit}
        FOR NO KEY UPDATE SKIP LOCKED)
      RETURNING id`;
    if (!claimed.length) return [];
    return this.prisma.payment.findMany({ where: { id: { in: claimed.map((c) => c.id) } } });
  }

  /**
   * Under the payment lock: the automatic refund of this payment's captured amount (pending;
   * staff process it in B5b). Idempotent (one per payment). The ceiling (refunds of a payment
   * ≤ captured_amount) is checked here and again by the database trigger.
   */
  async createAutoRefund(
    tx: Prisma.TransactionClient,
    payment: Payment,
    reason: AutoRefundReason,
    now: Date,
  ): Promise<void> {
    const captured = payment.capturedAmount;
    if (captured === null || captured <= 0) throw new Error('refund without a captured amount');
    const refunded = await tx.refund.aggregate({
      where: { paymentId: payment.id, status: { not: 'failed' } },
      _sum: { amount: true },
    });
    const existing = await tx.refund.findFirst({
      where: { paymentId: payment.id, reason },
      select: { id: true },
    });
    if (existing) return;
    if ((refunded._sum.amount ?? 0) + captured > captured) {
      throw new Error(`refund ceiling reached for payment ${payment.id}`);
    }
    await tx.refund.createMany({
      data: [
        {
          orderId: payment.orderId,
          paymentId: payment.id,
          amount: captured,
          method: payment.method === 'cod' ? 'bank' : payment.method,
          status: 'pending',
          reason,
          createdAt: now,
          updatedAt: now,
        },
      ],
      skipDuplicates: true,
    });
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

  /** Records what the gateway captured, with the payment's resulting status. */
  recordCapture(
    tx: Prisma.TransactionClient,
    id: string,
    verified: VerifiedPayment,
    status: 'failed',
    now: Date,
  ) {
    return tx.payment.update({
      where: { id },
      data: {
        status,
        capturedAmount: verified.amount,
        capturedCurrency: verified.currency,
        gatewayTxnId: verified.gatewayTxnId ?? null,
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
