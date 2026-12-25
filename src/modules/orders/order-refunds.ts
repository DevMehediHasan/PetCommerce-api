import type { Prisma } from '../../generated/prisma/client.js';

type Db = Pick<Prisma.TransactionClient, 'refund' | '$queryRaw' | 'order'>;

/**
 * Refund reasons that are NOT the order's own money (an extra, late, mismatched or reviewed
 * payment): they have their own ceiling (the payment's captured amount) and never count towards
 * the order's refundable amount nor its `refunded` payment status (CLAUDE.md B5b-1b note c).
 */
export const SEPARATE_MONEY_REASONS = [
  'duplicate_payment',
  'late_payment',
  'amount_mismatch',
  'review_refund',
];

/** Order money still refundable: total − its refunds that are not failed (0 unless paid). */
export async function orderRefundable(
  db: Pick<Prisma.TransactionClient, 'refund'>,
  order: { id: string; total: number; paymentStatus: string },
): Promise<number> {
  if (order.paymentStatus !== 'paid') return 0;
  const refunded = await db.refund.aggregate({
    where: {
      orderId: order.id,
      status: { not: 'failed' },
      OR: [{ reason: null }, { reason: { notIn: SEPARATE_MONEY_REASONS } }],
    },
    _sum: { amount: true },
  });
  return Math.max(0, order.total - (refunded._sum.amount ?? 0));
}

/**
 * After a refund became processed, under the order row lock: the order turns `refunded` only
 * when its own money came back in full (processed refunds of order money ≥ total). Separate
 * money (duplicate / late / mismatched / reviewed payments) never counts. Returns true if set.
 */
export async function markRefundedIfDone(db: Db, orderId: string, now: Date): Promise<boolean> {
  const [row] = await db.$queryRaw<Array<{ done: boolean }>>`
    SELECT o.payment_status = 'paid' AND coalesce((
      SELECT sum(r.amount) FROM refunds r
      WHERE r.order_id = o.id AND r.status = 'processed'
        AND (r.reason IS NULL OR NOT (r.reason = ANY(${SEPARATE_MONEY_REASONS}::text[])))
    ), 0) >= o.total AS done
    FROM orders o WHERE o.id = ${orderId}::uuid`;
  if (!row?.done) return false;
  await db.order.update({
    where: { id: orderId },
    data: { paymentStatus: 'refunded', updatedAt: now },
  });
  return true;
}
