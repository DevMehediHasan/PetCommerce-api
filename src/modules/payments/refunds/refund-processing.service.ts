import { Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';

import { iso } from '../../../contract/mappers.js';
import type { Paginated } from '../../../contract/types/index.js';
import { AppException } from '../../../core/errors/app-exception.js';
import { ErrorCode } from '../../../core/errors/error-codes.js';
import { validationException } from '../../../core/errors/validation.js';
import { type PageRequest, paginated } from '../../../core/http/pagination.js';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import { JobHeartbeat } from '../../../core/queue/job-heartbeat.js';
import { type Clock, InjectClock } from '../../../core/time/clock.js';
import type { Payment, Prisma, Refund } from '../../../generated/prisma/client.js';
import type { AdminPrincipal } from '../../admin/admin-session.service.js';
import { type AuditActor, AuditService } from '../../audit-log/audit.service.js';
import {
  markRefundedIfDone,
  orderRefundable,
  SEPARATE_MONEY_REASONS,
} from '../../orders/order-refunds.js';
import { OrderReleaseService } from '../../orders/order-release.service.js';
import { GatewayRegistry } from '../gateway/gateway-registry.js';
import {
  gatewayCall,
  GATEWAY_TIMEOUTS,
  GatewayUnavailableError,
  type RefundStatusResult,
} from '../gateway/payment-gateway.js';

type Tx = Prisma.TransactionClient;

/** A gateway attempt is left alone this long (its own answer may still come). */
export const REFUND_LEASE_MS = 60_000;
/** Scheduler id and heartbeat name. */
export const REFUND_RECONCILE_JOB = 'refunds-reconcile';
export const REFUND_RECONCILE_BATCH = 50;
/** Staff "not refunded" decisions are re-checked at the gateway this long (khyal 4). */
const LATE_CHECK_MS = 7 * 86_400_000;
const LATE_REVIEW = 'gateway_processed_after_not_refunded';

const SYSTEM: AuditActor = {
  adminUserId: null,
  actorType: 'system',
  ip: null,
  userAgent: null,
  requestId: null,
};

/* ─── Input schemas ───────────────────────────────────────────────────────── */

const version = z.number().int().positive();
const reference = z.string().trim().min(3).max(120);
const note = z.string().trim().min(3).max(1000);

export const processSchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('gateway'), version, note: note.optional() }),
  z.strictObject({ mode: z.literal('manual'), version, reference, note: note.optional() }),
]);
export const resolveSchema = z.discriminatedUnion('outcome', [
  z.strictObject({ outcome: z.literal('processed'), version, reference, note: note.optional() }),
  z.strictObject({ outcome: z.literal('not_refunded'), version, note }),
]);
export const retrySchema = z.strictObject({ version, note: note.optional() });
export const failSchema = z.strictObject({ version, note });

export interface RefundListFilters {
  status?: 'pending' | 'processing' | 'processed' | 'failed';
  method?: 'bkash' | 'nagad' | 'bank' | 'card';
  orderId?: string;
  from?: string;
  to?: string;
  needsAttention?: boolean;
}

export interface RefundReconcileReport {
  checked: number;
  processed: number;
  failed: number;
  resent: number;
  unknown: number;
  flagged: number;
}

/* ─── Errors ──────────────────────────────────────────────────────────────── */

const notFound = () => new AppException(404, ErrorCode.REFUND_NOT_FOUND, 'Refund not found.');
const inProgress = () =>
  new AppException(
    409,
    ErrorCode.REFUND_IN_PROGRESS,
    'This refund is being sent to the gateway. Wait a minute and reload.',
  );
const notPending = (status: string) =>
  new AppException(
    409,
    ErrorCode.REFUND_NOT_PENDING,
    `This refund is ${status}; that action is not possible now.`,
    { status },
  );
const needsReview = () =>
  new AppException(
    409,
    ErrorCode.REFUND_NEEDS_REVIEW,
    'The gateway reports this refund as paid. It needs a manual review; nothing was sent again.',
  );
const versionConflict = (currentVersion: number) =>
  new AppException(
    409,
    ErrorCode.VERSION_CONFLICT,
    'This refund changed since you loaded it. Reload and try again.',
    { currentVersion },
  );
const exceeds = (refundable: number) =>
  new AppException(
    422,
    ErrorCode.REFUND_EXCEEDS_PAID,
    `At most ৳${(refundable / 100).toFixed(2)} can still be refunded.`,
    { refundable },
  );

/** Audit rows keep only the end of a reference (it identifies a money transfer). */
const maskRef = (ref: string | null | undefined) => (ref ? `•••${ref.slice(-4)}` : null);
/** Gateway idempotency ref of the refund's current attempt (a retry is a new attempt). */
const attemptRef = (refund: Pick<Refund, 'id' | 'attempts'>) => `${refund.id}-${refund.attempts}`;

/**
 * Refund processing (B5b-1b, CLAUDE.md notes a–c).
 *
 * pending ──(gateway: claim COMMITS first)──▶ processing ──gateway answer──▶ processed | failed
 *    │                                            │  (no / unknown answer: stays processing)
 *    └──(manual: reference)──▶ processed          └─ reconcile asks refundStatus() first; only
 *                                                    "not_found" sends refund() once more
 * Staff resolve a processing refund whose outcome cannot be known (lease over): "processed"
 * (reference) or "not refunded" (note) → failed; only failed can be retried (→ pending).
 * A processing refund is never set to failed without an answer (note b).
 *
 * Every state change: order row lock → refund row lock (FOR UPDATE), conditional on the state
 * read under it; the DB trigger caps refunds at the captured amount. Gateway calls happen
 * outside any transaction. Logs carry ids and order numbers only (no reference, phone, email).
 */
@Injectable()
export class RefundProcessingService {
  private readonly logger = new Logger(RefundProcessingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly release: OrderReleaseService,
    private readonly gateways: GatewayRegistry,
    private readonly audit: AuditService,
    private readonly heartbeat: JobHeartbeat,
    @InjectClock() private readonly clock: Clock,
  ) {}

  /* ─── Read ─── */

  async list(filters: RefundListFilters, page: PageRequest): Promise<Paginated<RefundView>> {
    const now = this.clock.now();
    const and: Prisma.RefundWhereInput[] = [];
    if (filters.status) and.push({ status: filters.status });
    if (filters.method) and.push({ method: filters.method });
    if (filters.orderId) and.push({ orderId: filters.orderId });
    if (filters.from) and.push({ createdAt: { gte: new Date(`${filters.from}T00:00:00+06:00`) } });
    if (filters.to) {
      const end = new Date(`${filters.to}T00:00:00+06:00`);
      end.setUTCDate(end.getUTCDate() + 1);
      and.push({ createdAt: { lt: end } });
    }
    if (filters.needsAttention) {
      and.push({
        OR: [
          { reviewReason: { not: null } },
          {
            status: 'processing',
            processingStartedAt: { lt: new Date(now.getTime() - REFUND_LEASE_MS) },
          },
        ],
      });
    }
    const where: Prisma.RefundWhereInput = and.length ? { AND: and } : {};
    const [rows, total] = await Promise.all([
      this.prisma.refund.findMany({
        where,
        include: REFUND_INCLUDE,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: page.offset,
        take: page.pageSize,
      }),
      this.prisma.refund.count({ where }),
    ]);
    return paginated(
      rows.map((r) => toView(r, now)),
      total,
      page,
    );
  }

  async get(id: string): Promise<RefundView> {
    const row = await this.prisma.refund.findUnique({ where: { id }, include: REFUND_INCLUDE });
    if (!row) throw notFound();
    return toView(row, this.clock.now());
  }

  /* ─── Process ─── */

  async process(
    admin: AdminPrincipal,
    actor: AuditActor,
    id: string,
    input: z.output<typeof processSchema>,
  ): Promise<RefundView> {
    if (input.mode === 'manual') {
      await this.locked(id, async (tx, refund, order) => {
        this.assertPending(refund, input.version);
        const now = this.clock.now();
        await tx.refund.update({
          where: { id },
          data: {
            status: 'processed',
            mode: 'manual',
            reference: input.reference,
            processedAt: now,
            processedById: admin.adminId,
            note: input.note ?? refund.note,
            lastError: null,
            updatedAt: now,
          },
        });
        const refunded = await markRefundedIfDone(tx, order.id, now);
        await this.audit.record(tx, actor, {
          action: 'refund.processed',
          entityType: 'refund',
          entityId: id,
          before: { status: refund.status },
          after: {
            status: 'processed',
            mode: 'manual',
            reference: maskRef(input.reference),
            note: input.note ?? null,
            orderRefunded: refunded,
          },
        });
      });
      return this.get(id);
    }

    // Gateway: the claim (pending → processing) commits BEFORE the call, so a double click,
    // a parallel manual process or a crash can never send the refund twice unnoticed.
    const claimed = await this.locked(id, async (tx, refund) => {
      this.assertPending(refund, input.version);
      if (!refund.paymentId) {
        throw validationException([
          {
            message: 'Cash on delivery refunds are recorded by hand (mode manual, reference)',
            path: ['mode'],
          },
        ]);
      }
      const now = this.clock.now();
      const updated = await tx.refund.update({
        where: { id },
        data: {
          status: 'processing',
          mode: 'gateway',
          attempts: { increment: 1 },
          processingStartedAt: now,
          gatewayAttemptedAt: refund.gatewayAttemptedAt ?? now,
          processedById: admin.adminId,
          note: input.note ?? refund.note,
          lastError: null,
          updatedAt: now,
        },
      });
      await this.audit.record(tx, actor, {
        action: 'refund.sent',
        entityType: 'refund',
        entityId: id,
        before: { status: refund.status },
        after: { status: 'processing', mode: 'gateway', attempt: updated.attempts },
      });
      return updated;
    });
    await this.send(claimed);
    return this.get(id);
  }

  /** Staff settle a processing refund whose outcome cannot be known (after the lease). */
  async resolve(
    admin: AdminPrincipal,
    actor: AuditActor,
    id: string,
    input: z.output<typeof resolveSchema>,
  ): Promise<RefundView> {
    await this.locked(id, async (tx, refund, order) => {
      if (refund.status !== 'processing') throw notPending(refund.status);
      const now = this.clock.now();
      if (this.leaseActive(refund, now)) throw inProgress();
      if (refund.version !== input.version) throw versionConflict(refund.version);
      if (input.outcome === 'processed') {
        await tx.refund.update({
          where: { id },
          data: {
            status: 'processed',
            reference: input.reference,
            processedAt: now,
            processedById: admin.adminId,
            resolution: 'manual_processed',
            note: input.note ?? refund.note,
            lastError: null,
            updatedAt: now,
          },
        });
        const refunded = await markRefundedIfDone(tx, order.id, now);
        await this.audit.record(tx, actor, {
          action: 'refund.resolved',
          entityType: 'refund',
          entityId: id,
          before: { status: 'processing' },
          after: {
            status: 'processed',
            resolution: 'manual_processed',
            reference: maskRef(input.reference),
            note: input.note ?? null,
            orderRefunded: refunded,
          },
        });
      } else {
        await tx.refund.update({
          where: { id },
          data: {
            status: 'failed',
            resolution: 'not_refunded',
            processedById: admin.adminId,
            note: input.note,
            lastError: 'Marked not refunded by staff',
            updatedAt: now,
          },
        });
        await this.audit.record(tx, actor, {
          action: 'refund.resolved',
          entityType: 'refund',
          entityId: id,
          before: { status: 'processing' },
          after: { status: 'failed', resolution: 'not_refunded', note: input.note },
        });
      }
    });
    return this.get(id);
  }

  /**
   * failed → pending (a new attempt). A refund the gateway may still have paid is asked first:
   * paid → review flag + 409, still running → 409, unknown → 503; only "failed"/"not found"
   * at the gateway lets it go back to pending.
   */
  async retry(
    admin: AdminPrincipal,
    actor: AuditActor,
    id: string,
    input: z.output<typeof retrySchema>,
  ): Promise<RefundView> {
    const current = await this.prisma.refund.findUnique({ where: { id } });
    if (!current) throw notFound();
    if (current.status !== 'failed') throw notPending(current.status);
    if (current.reviewReason) throw needsReview();
    if (current.version !== input.version) throw versionConflict(current.version);
    if (current.mode === 'gateway' && current.gatewayAttemptedAt) {
      const status = await this.askStatus(current).catch((error: unknown) => {
        if (error instanceof GatewayUnavailableError) {
          throw new AppException(
            503,
            ErrorCode.SERVICE_UNAVAILABLE,
            'The payment gateway cannot be asked right now. Try again in a few minutes.',
          );
        }
        throw error;
      });
      if (status.status === 'processed') {
        await this.flagLate(id);
        throw needsReview();
      }
      if (status.status === 'pending') throw inProgress();
    }
    await this.locked(id, async (tx, refund, order) => {
      if (refund.status !== 'failed') throw notPending(refund.status);
      if (refund.reviewReason) throw needsReview();
      if (refund.version !== input.version) throw versionConflict(refund.version);
      await this.assertCeiling(tx, refund, order);
      const now = this.clock.now();
      await tx.refund.update({
        where: { id },
        data: {
          status: 'pending',
          mode: null,
          resolution: null,
          lastError: null,
          processedAt: null,
          processedById: admin.adminId,
          note: input.note ?? refund.note,
          updatedAt: now,
        },
      });
      await this.audit.record(tx, actor, {
        action: 'refund.retried',
        entityType: 'refund',
        entityId: id,
        before: { status: 'failed', resolution: refund.resolution },
        after: { status: 'pending', note: input.note ?? null },
      });
    });
    return this.get(id);
  }

  /** pending → failed (a refund queued by mistake). Never a processing one (note b). */
  async fail(
    admin: AdminPrincipal,
    actor: AuditActor,
    id: string,
    input: z.output<typeof failSchema>,
  ): Promise<RefundView> {
    await this.locked(id, async (tx, refund) => {
      this.assertPending(refund, input.version);
      const now = this.clock.now();
      await tx.refund.update({
        where: { id },
        data: {
          status: 'failed',
          processedById: admin.adminId,
          note: input.note,
          lastError: 'Cancelled by staff',
          updatedAt: now,
        },
      });
      await this.audit.record(tx, actor, {
        action: 'refund.cancelled',
        entityType: 'refund',
        entityId: id,
        before: { status: 'pending' },
        after: { status: 'failed', note: input.note },
      });
    });
    return this.get(id);
  }

  /* ─── Reconcile (job) ─── */

  /**
   * 1. Processing gateway refunds past their lease: re-claimed (compare-and-set on
   *    processing_started_at, so overlapping runs and staff resolve never act twice), then
   *    refundStatus(): processed/failed → final; pending/unknown → stays; not_found → refund()
   *    once (same attempt ref, idempotent at gateways that support it).
   * 2. Refunds staff marked "not refunded" in the last 7 days: if the gateway now says
   *    processed → review flag + error log; nothing is sent again (khyal 4).
   */
  async reconcile(limit = REFUND_RECONCILE_BATCH): Promise<RefundReconcileReport> {
    const report: RefundReconcileReport = {
      checked: 0,
      processed: 0,
      failed: 0,
      resent: 0,
      unknown: 0,
      flagged: 0,
    };
    const now = this.clock.now();
    const stale = await this.prisma.refund.findMany({
      where: {
        status: 'processing',
        mode: 'gateway',
        processingStartedAt: { lt: new Date(now.getTime() - REFUND_LEASE_MS) },
      },
      orderBy: [{ processingStartedAt: 'asc' }, { id: 'asc' }],
      take: limit,
    });
    for (const row of stale) {
      const claimed = await this.reclaim(row);
      if (!claimed) continue;
      report.checked++;
      let status: RefundStatusResult;
      try {
        status = await this.askStatus(claimed);
      } catch (error) {
        if (!(error instanceof GatewayUnavailableError)) throw error;
        await this.noteUnknown(claimed, 'Gateway status unavailable; checking again later');
        report.unknown++;
        continue;
      }
      if (status.status === 'not_found') {
        report.resent++;
        const outcome = await this.send(claimed);
        if (outcome === 'processed') report.processed++;
        if (outcome === 'failed') report.failed++;
        continue;
      }
      if (status.status === 'pending') {
        await this.noteUnknown(claimed, 'Gateway still processing the refund');
        report.unknown++;
        continue;
      }
      const outcome = await this.applyOutcome(claimed, status.status, status.reference ?? null);
      if (outcome === 'processed') report.processed++;
      if (outcome === 'failed') report.failed++;
    }

    const late = await this.prisma.refund.findMany({
      where: {
        resolution: 'not_refunded',
        reviewReason: null,
        mode: 'gateway',
        processingStartedAt: { gte: new Date(now.getTime() - LATE_CHECK_MS) },
      },
      orderBy: [{ processingStartedAt: 'asc' }, { id: 'asc' }],
      take: limit,
    });
    for (const row of late) {
      try {
        const status = await this.askStatus(row);
        if (status.status === 'processed' && (await this.flagLate(row.id))) report.flagged++;
      } catch (error) {
        if (!(error instanceof GatewayUnavailableError)) throw error;
      }
    }
    await this.heartbeat.record(REFUND_RECONCILE_JOB, this.clock.now());
    return report;
  }

  /* ─── Internals ─── */

  /** Calls refund() for the claimed attempt and applies the answer (no answer: stays). */
  private async send(claimed: Refund): Promise<'processed' | 'failed' | 'unknown' | 'superseded'> {
    const payment = await this.paymentOf(claimed);
    const gateway = this.gateways.byName(payment.gateway);
    try {
      const result = await gatewayCall(
        () =>
          gateway.refund({
            sessionId: payment.sessionId,
            gatewayRef: payment.gatewayRef,
            gatewayTxnId: payment.gatewayTxnId,
            amount: claimed.amount,
            reason: claimed.reason ?? 'refund',
            idempotencyRef: attemptRef(claimed),
          }),
        GATEWAY_TIMEOUTS.refund,
      );
      if (result.status === 'pending') {
        await this.noteUnknown(claimed, 'Gateway accepted the refund; waiting for the result');
        return 'unknown';
      }
      return this.applyOutcome(claimed, result.status, result.reference ?? null);
    } catch (error) {
      if (!(error instanceof GatewayUnavailableError)) throw error;
      await this.noteUnknown(
        claimed,
        'Gateway did not answer; the result is checked automatically',
      );
      this.logger.warn(`Refund ${claimed.id}: gateway answer unknown, left processing`);
      return 'unknown';
    }
  }

  /** The gateway's final answer for the attempt that `claimed` holds. */
  private async applyOutcome(
    claimed: Refund,
    status: 'processed' | 'failed',
    reference: string | null,
  ): Promise<'processed' | 'failed' | 'superseded'> {
    const result = await this.locked(claimed.id, async (tx, refund, order) => {
      const now = this.clock.now();
      const same =
        refund.status === 'processing' &&
        refund.processingStartedAt?.getTime() === claimed.processingStartedAt?.getTime();
      if (!same) {
        // Staff resolved it (or another run took it over) meanwhile.
        if (status === 'processed' && refund.resolution === 'not_refunded') {
          await this.markLate(tx, refund, order.orderNumber);
        }
        return 'superseded' as const;
      }
      if (status === 'processed') {
        await tx.refund.update({
          where: { id: refund.id },
          data: {
            status: 'processed',
            reference: reference ?? `gateway-${refund.id}`,
            gatewayRef: reference,
            processedAt: now,
            lastError: null,
            updatedAt: now,
          },
        });
        const refunded = await markRefundedIfDone(tx, order.id, now);
        await this.audit.record(tx, SYSTEM, {
          action: 'refund.processed',
          entityType: 'refund',
          entityId: refund.id,
          before: { status: 'processing' },
          after: {
            status: 'processed',
            mode: 'gateway',
            reference: maskRef(reference),
            orderRefunded: refunded,
          },
        });
        return 'processed' as const;
      }
      await tx.refund.update({
        where: { id: refund.id },
        data: { status: 'failed', lastError: 'The gateway refused the refund', updatedAt: now },
      });
      await this.audit.record(tx, SYSTEM, {
        action: 'refund.failed',
        entityType: 'refund',
        entityId: refund.id,
        before: { status: 'processing' },
        after: { status: 'failed', mode: 'gateway' },
      });
      return 'failed' as const;
    });
    if (result === 'failed') {
      this.logger.warn(`Refund ${claimed.id}: the gateway refused it (failed, can be retried)`);
    }
    return result;
  }

  /** Lease kept; only the note changes (still the same attempt). */
  private async noteUnknown(claimed: Refund, message: string): Promise<void> {
    await this.prisma.refund.updateMany({
      where: {
        id: claimed.id,
        status: 'processing',
        processingStartedAt: claimed.processingStartedAt,
      },
      data: { lastError: message },
    });
  }

  /** Compare-and-set: a stale attempt is taken over by exactly one reconcile run. */
  private async reclaim(row: Refund): Promise<Refund | null> {
    const now = this.clock.now();
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
      UPDATE refunds SET processing_started_at = ${now}
      WHERE id = ${row.id}::uuid AND status = 'processing'
        AND processing_started_at = ${row.processingStartedAt}
      RETURNING id`;
    if (!rows.length) return null;
    return this.prisma.refund.findUnique({ where: { id: row.id } });
  }

  private async askStatus(refund: Refund): Promise<RefundStatusResult> {
    const payment = await this.paymentOf(refund);
    const gateway = this.gateways.byName(payment.gateway);
    return gatewayCall(
      () =>
        gateway.refundStatus({
          sessionId: payment.sessionId,
          gatewayRef: payment.gatewayRef,
          idempotencyRef: attemptRef(refund),
        }),
      GATEWAY_TIMEOUTS.verify,
    );
  }

  /** Under the locks: flag a refund the gateway paid although staff said it was not. */
  private async flagLate(id: string): Promise<boolean> {
    return this.locked(id, async (tx, refund, order) => {
      if (refund.reviewReason) return false;
      await this.markLate(tx, refund, order.orderNumber);
      return true;
    });
  }

  private async markLate(tx: Tx, refund: Refund, orderNumber: string): Promise<void> {
    if (refund.reviewReason) return;
    await tx.refund.update({
      where: { id: refund.id },
      data: { reviewReason: LATE_REVIEW, updatedAt: this.clock.now() },
    });
    await this.audit.record(tx, SYSTEM, {
      action: 'refund.review_flagged',
      entityType: 'refund',
      entityId: refund.id,
      after: { reviewReason: LATE_REVIEW, status: refund.status },
    });
    this.logger.error(
      `Refund ${refund.id} (order ${orderNumber}): the gateway reports it paid after staff ` +
        'marked it not refunded. Manual review needed; nothing was sent again.',
    );
  }

  private assertPending(refund: Refund, expectedVersion: number): void {
    if (refund.status === 'processing') throw inProgress();
    if (refund.status !== 'pending') throw notPending(refund.status);
    if (refund.version !== expectedVersion) throw versionConflict(refund.version);
  }

  private leaseActive(refund: Refund, now: Date): boolean {
    return (
      !!refund.processingStartedAt &&
      now.getTime() - refund.processingStartedAt.getTime() < REFUND_LEASE_MS
    );
  }

  /** failed → pending counts towards the ceiling again. */
  private async assertCeiling(
    tx: Tx,
    refund: Refund,
    order: { id: string; total: number; paymentStatus: string },
  ): Promise<void> {
    if (refund.reason && SEPARATE_MONEY_REASONS.includes(refund.reason)) {
      const payment = refund.paymentId
        ? await tx.payment.findUnique({ where: { id: refund.paymentId } })
        : null;
      const others = await tx.refund.aggregate({
        where: { paymentId: refund.paymentId, status: { not: 'failed' }, id: { not: refund.id } },
        _sum: { amount: true },
      });
      const left = (payment?.capturedAmount ?? 0) - (others._sum.amount ?? 0);
      if (refund.amount > left) throw exceeds(Math.max(0, left));
      return;
    }
    const refundable = await orderRefundable(tx, order);
    if (refund.amount > refundable) throw exceeds(refundable);
  }

  private async paymentOf(refund: Refund): Promise<Payment> {
    if (!refund.paymentId) throw new Error(`refund ${refund.id} has no payment`);
    return this.prisma.payment.findUniqueOrThrow({ where: { id: refund.paymentId } });
  }

  /** order row lock → refund row lock, then work (one transaction). */
  private async locked<T>(
    id: string,
    work: (
      tx: Tx,
      refund: Refund,
      order: { id: string; orderNumber: string; total: number; paymentStatus: string },
    ) => Promise<T>,
  ): Promise<T> {
    const head = await this.prisma.refund.findUnique({
      where: { id },
      select: { orderId: true },
    });
    if (!head) throw notFound();
    return this.release.transaction(async (tx) => {
      const order = await this.release.lockOrder(tx, { id: head.orderId });
      if (!order) throw notFound();
      const [refund] = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM refunds WHERE id = ${id}::uuid FOR UPDATE`;
      if (!refund) throw notFound();
      const row = await tx.refund.findUniqueOrThrow({ where: { id } });
      return work(tx, row, order);
    });
  }
}

/* ─── View ────────────────────────────────────────────────────────────────── */

const REFUND_INCLUDE = {
  order: { select: { id: true, orderNumber: true, paymentMethod: true, status: true } },
  processedBy: { select: { id: true, name: true } },
} as const satisfies Prisma.RefundInclude;
type RefundRow = Prisma.RefundGetPayload<{ include: typeof REFUND_INCLUDE }>;

export interface RefundView {
  id: string;
  order: { id: string; orderNumber: string; paymentMethod: string; status: string };
  paymentId: string | null;
  amount: number;
  method: string;
  status: string;
  mode: string | null;
  reason: string | null;
  reference: string | null;
  attempts: number;
  lastError: string | null;
  resolution: string | null;
  reviewReason: string | null;
  note: string | null;
  processedBy: { id: string; name: string } | null;
  processedAt: string | null;
  /** processing and its attempt's lease is over: staff may resolve it by hand. */
  canResolve: boolean;
  version: number;
  createdAt: string;
  updatedAt: string;
}

function toView(row: RefundRow, now: Date): RefundView {
  return {
    id: row.id,
    order: row.order,
    paymentId: row.paymentId,
    amount: row.amount,
    method: row.method,
    status: row.status,
    mode: row.mode,
    reason: row.reason,
    reference: row.reference,
    attempts: row.attempts,
    lastError: row.lastError,
    resolution: row.resolution,
    reviewReason: row.reviewReason,
    note: row.note,
    processedBy: row.processedBy,
    processedAt: row.processedAt ? iso(row.processedAt) : null,
    canResolve:
      row.status === 'processing' &&
      !!row.processingStartedAt &&
      now.getTime() - row.processingStartedAt.getTime() >= REFUND_LEASE_MS,
    version: row.version,
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}
