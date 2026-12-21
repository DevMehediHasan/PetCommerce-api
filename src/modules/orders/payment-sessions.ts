import type { PaymentSession } from '../../contract/types/index.js';
import { randomToken } from '../../core/security/hashing.js';
import type { Prisma } from '../../generated/prisma/client.js';

/** A gateway session lasts 15 minutes, never past the order's payment deadline. */
export const PAYMENT_SESSION_MINUTES = 15;

/** Where the browser is sent for a session (mock: the backend's dev-only gateway page, B4b). */
export function redirectUrlFor(gateway: string, sessionId: string): string {
  return `/api/v1/payments/${gateway}/${encodeURIComponent(sessionId)}`;
}

/**
 * Starts a new gateway session for an unpaid online order. Older pending sessions of the order
 * are cancelled: only the newest one can be paid (the mock's rule). Caller holds the order row
 * lock (or just inserted the order) and sets payment_status = pending.
 */
export async function createPaymentSession(
  tx: Prisma.TransactionClient,
  order: {
    id: string;
    orderNumber: string;
    paymentMethod: 'bkash' | 'nagad' | 'card';
    total: number;
    paymentDueAt: Date | null;
  },
  gateway: string,
  now: Date,
): Promise<PaymentSession> {
  await tx.payment.updateMany({
    where: { orderId: order.id, status: 'pending' },
    data: { status: 'cancelled' },
  });
  const sessionId = `pay_${randomToken(16)}`;
  const limit = now.getTime() + PAYMENT_SESSION_MINUTES * 60_000;
  const expiresAt = new Date(Math.min(limit, order.paymentDueAt?.getTime() ?? limit));
  await tx.payment.create({
    data: {
      orderId: order.id,
      method: order.paymentMethod,
      gateway,
      sessionId,
      amount: order.total,
      currency: 'BDT',
      status: 'pending',
      expiresAt,
      createdAt: now,
    },
  });
  return {
    id: sessionId,
    orderNumber: order.orderNumber,
    method: order.paymentMethod,
    amount: order.total,
    redirectUrl: redirectUrlFor(gateway, sessionId),
    expiresAt: expiresAt.toISOString(),
  };
}
