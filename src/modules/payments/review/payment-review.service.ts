import { Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';

import { iso } from '../../../contract/mappers.js';
import type { Paginated } from '../../../contract/types/index.js';
import { AppException } from '../../../core/errors/app-exception.js';
import { ErrorCode } from '../../../core/errors/error-codes.js';
import { type PageRequest, paginated } from '../../../core/http/pagination.js';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import { type Clock, InjectClock } from '../../../core/time/clock.js';
import type { Payment, Prisma } from '../../../generated/prisma/client.js';
import type { AdminPrincipal } from '../../admin/admin-session.service.js';
import { type AuditActor, AuditService } from '../../audit-log/audit.service.js';
import { OrderReleaseService } from '../../orders/order-release.service.js';
import { GATEWAY_TIMEOUTS, GatewayUnavailableError } from '../gateway/payment-gateway.js';
import { PaymentSessionsService, type ReviewReason } from '../payment-sessions.service.js';
import { PaymentSettlementService, type SettleResult } from '../payment-settlement.service.js';

type Tx = Prisma.TransactionClient;

export const REVIEW_ACTIONS = ['refund_captured', 'apply_to_order', 'dismiss'] as const;
export type ReviewAction = (typeof REVIEW_ACTIONS)[number];

export const resolveReviewSchema = z.strictObject({
  action: z.enum(REVIEW_ACTIONS),
  note: z.string().trim().min(3).max(1000),
});

/**
 * Which actions a review reason allows.
 *   session_mismatch  — all three
 *   currency_mismatch — refund or dismiss (never applied: another currency)
 *   txn_conflict      — dismiss only: the gateway transaction belongs to ANOTHER payment, so
 *                       its money is that payment's; refunding here could send it back twice.
 *                       Staff settle it at the gateway and record it with a note.
 */
export function allowedActions(reason: string | null): ReviewAction[] {
  if (!reason) return [];
  if (reason === 'session_mismatch') return ['refund_captured', 'apply_to_order', 'dismiss'];
  if (reason === 'currency_mismatch') return ['refund_captured', 'dismiss'];
  return ['dismiss'];
}

const NOT_ALLOWED_MESSAGE: Record<string, string> = {
  currency_mismatch:
    'A payment in another currency can never be applied to the order. Refund it instead.',
  txn_conflict:
    "This payment's gateway transaction belongs to another payment, so it can be neither applied nor refunded here. Check it at the gateway and dismiss it with a note.",
};

const alreadyResolved = () =>
  new AppException(
    409,
    ErrorCode.REVIEW_ALREADY_RESOLVED,
    'This payment review was already resolved. Reload to see the result.',
  );
const notAllowed = (message: string, details?: Record<string, unknown>) =>
  new AppException(422, ErrorCode.REVIEW_ACTION_NOT_ALLOWED, message, details);
const notFound = () => new AppException(404, ErrorCode.PAYMENT_NOT_FOUND, 'Payment not found.');

const REVIEW_INCLUDE = {
  order: {
    select: { id: true, orderNumber: true, status: true, paymentStatus: true, total: true },
  },
  reviewResolvedBy: { select: { id: true, name: true } },
} as const satisfies Prisma.PaymentInclude;
type ReviewRow = Prisma.PaymentGetPayload<{ include: typeof REVIEW_INCLUDE }>;

export interface PaymentReviewView {
  id: string;
  order: ReviewRow['order'];
  method: string;
  gateway: string;
  status: string;
  amount: number;
  currency: string;
  capturedAmount: number | null;
  capturedCurrency: string | null;
  reviewReason: string | null;
  resolution: string | null;
  note: string | null;
  resolvedBy: { id: string; name: string } | null;
  resolvedAt: string | null;
  actions: ReviewAction[];
  createdAt: string;
}

const RESOLUTION: Record<ReviewAction, string> = {
  refund_captured: 'refund_captured',
  apply_to_order: 'apply_to_order',
  dismiss: 'dismissed',
};

/**
 * Payments the settlement could not accept automatically (txn conflict, currency or session
 * mismatch: payments.review_reason). Staff resolve each once (note + re-auth + audit):
 *   refund_captured — pending refund of the captured amount (reason review_refund; separate
 *                     money, its ceiling is the payment's captured amount). Never for
 *                     txn_conflict (the money is another payment's).
 *   apply_to_order  — session mismatch only: re-verified at the gateway, amount and currency
 *                     must equal the order's; then the normal settle path (order paid / revive /
 *                     duplicate or late payment refund)
 *   dismiss         — nothing changes (e.g. handled at the gateway)
 * Resolving twice → 409 REVIEW_ALREADY_RESOLVED (checked under the payment row lock).
 */
@Injectable()
export class PaymentReviewService {
  private readonly logger = new Logger(PaymentReviewService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly release: OrderReleaseService,
    private readonly sessions: PaymentSessionsService,
    private readonly settlement: PaymentSettlementService,
    private readonly audit: AuditService,
    @InjectClock() private readonly clock: Clock,
  ) {}

  async list(
    filters: { resolved?: boolean; reason?: ReviewReason },
    page: PageRequest,
  ): Promise<Paginated<PaymentReviewView>> {
    const where: Prisma.PaymentWhereInput = {
      reviewReason: filters.reason ?? { not: null },
      ...(filters.resolved === undefined
        ? {}
        : { reviewResolution: filters.resolved ? { not: null } : null }),
    };
    const [rows, total] = await Promise.all([
      this.prisma.payment.findMany({
        where,
        include: REVIEW_INCLUDE,
        orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
        skip: page.offset,
        take: page.pageSize,
      }),
      this.prisma.payment.count({ where }),
    ]);
    return paginated(rows.map(toView), total, page);
  }

  async resolve(
    admin: AdminPrincipal,
    actor: AuditActor,
    paymentId: string,
    input: z.output<typeof resolveReviewSchema>,
  ): Promise<PaymentReviewView> {
    const payment = await this.prisma.payment.findUnique({ where: { id: paymentId } });
    if (!payment || !payment.reviewReason) throw notFound();
    if (payment.reviewResolution) throw alreadyResolved();
    if (!allowedActions(payment.reviewReason).includes(input.action)) {
      throw notAllowed(
        NOT_ALLOWED_MESSAGE[payment.reviewReason] ??
          'This action is not possible for this payment.',
        { reviewReason: payment.reviewReason, allowed: allowedActions(payment.reviewReason) },
      );
    }

    if (input.action === 'apply_to_order') {
      await this.applyToOrder(admin, actor, payment, input.note);
    } else {
      await this.release.transaction(async (tx) => {
        await this.release.lockOrder(tx, { id: payment.orderId });
        const locked = await this.sessions.lock(tx, payment.id);
        const now = this.clock.now();
        await this.markResolved(tx, admin, locked, input.action, input.note, now);
        let refundId: string | null = null;
        if (input.action === 'refund_captured') {
          if (!locked.capturedAmount || locked.capturedAmount <= 0) {
            throw notAllowed(
              'Nothing was captured for this payment, so there is nothing to refund.',
            );
          }
          const refund = await tx.refund.create({
            data: {
              orderId: locked.orderId,
              paymentId: locked.id,
              amount: locked.capturedAmount,
              method: locked.method === 'cod' ? 'bank' : locked.method,
              status: 'pending',
              reason: 'review_refund',
              note: input.note,
              createdAt: now,
              updatedAt: now,
            },
          });
          refundId = refund.id;
        }
        await this.audit.record(tx, actor, {
          action: 'payment.review_resolved',
          entityType: 'payment',
          entityId: locked.id,
          before: { reviewReason: locked.reviewReason, resolution: null },
          after: { resolution: RESOLUTION[input.action], note: input.note, refundId },
        });
      });
    }
    const row = await this.prisma.payment.findUniqueOrThrow({
      where: { id: paymentId },
      include: REVIEW_INCLUDE,
    });
    return toView(row);
  }

  private async applyToOrder(
    admin: AdminPrincipal,
    actor: AuditActor,
    payment: Payment,
    note: string,
  ): Promise<void> {
    let verified;
    try {
      verified = await this.sessions.verify(payment, GATEWAY_TIMEOUTS.verify);
    } catch (error) {
      if (!(error instanceof GatewayUnavailableError)) throw error;
      throw new AppException(
        503,
        ErrorCode.SERVICE_UNAVAILABLE,
        'The payment gateway cannot be asked right now. Try again in a few minutes.',
      );
    }
    if (
      verified.status !== 'paid' ||
      verified.amount !== payment.amount ||
      verified.currency !== payment.currency
    ) {
      throw notAllowed(
        'The gateway does not report this exact amount as paid, so it cannot be applied to the order.',
        { gatewayStatus: verified.status },
      );
    }
    let before: string | null = null;
    const result = await this.settlement.applyReviewed(
      payment,
      { ...verified, sessionId: payment.sessionId },
      async (tx, locked) => {
        before = locked.reviewReason;
        await this.markResolved(tx, admin, locked, 'apply_to_order', note, this.clock.now());
      },
      async (tx, applied: SettleResult) => {
        if (applied.kind === 'review') {
          throw notAllowed(
            'The gateway transaction of this payment belongs to another payment. Check it at the gateway and dismiss it with a note.',
            { reviewReason: applied.reason },
          );
        }
        await this.audit.record(tx, actor, {
          action: 'payment.review_resolved',
          entityType: 'payment',
          entityId: payment.id,
          before: { reviewReason: before, resolution: null },
          after: {
            resolution: 'apply_to_order',
            note,
            outcome: applied.kind,
            ...(applied.kind === 'refund' ? { refundReason: applied.reason } : {}),
          },
        });
      },
    );
    this.logger.log(`Payment ${payment.id} under review applied to its order (${result.kind})`);
  }

  /** Under the payment row lock: once only. */
  private async markResolved(
    tx: Tx,
    admin: AdminPrincipal,
    locked: Payment,
    action: ReviewAction,
    note: string,
    now: Date,
  ): Promise<void> {
    if (!locked.reviewReason) throw notFound();
    if (locked.reviewResolution) throw alreadyResolved();
    await tx.payment.update({
      where: { id: locked.id },
      data: {
        reviewResolution: RESOLUTION[action],
        reviewNote: note,
        reviewResolvedById: admin.adminId,
        reviewResolvedAt: now,
        updatedAt: now,
      },
    });
  }
}

function toView(row: ReviewRow): PaymentReviewView {
  return {
    id: row.id,
    order: row.order,
    method: row.method,
    gateway: row.gateway,
    status: row.status,
    amount: row.amount,
    currency: row.currency,
    capturedAmount: row.capturedAmount,
    capturedCurrency: row.capturedCurrency,
    reviewReason: row.reviewReason,
    resolution: row.reviewResolution,
    note: row.reviewNote,
    resolvedBy: row.reviewResolvedBy,
    resolvedAt: row.reviewResolvedAt ? iso(row.reviewResolvedAt) : null,
    actions: row.reviewResolution ? [] : allowedActions(row.reviewReason),
    createdAt: iso(row.createdAt),
  };
}
