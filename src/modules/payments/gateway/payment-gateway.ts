import type { PaymentMethod } from '../../../contract/types/index.js';

export type OnlineMethod = Exclude<PaymentMethod, 'cod'>;
export type GatewayName = 'mock';

/** What the gateway's server-side verify says about a session. The ONLY source of truth. */
export type VerifiedStatus = 'paid' | 'failed' | 'cancelled' | 'pending' | 'not_found';

export interface VerifiedPayment {
  status: VerifiedStatus;
  /** Our session id as the gateway reports it (must equal the one we asked about). */
  sessionId: string;
  /** Captured amount in poisha (meaningful when status = paid). */
  amount: number;
  currency: string;
  gatewayTxnId?: string;
  paidAt?: Date;
  /** Raw gateway response, stored in payment_events (never logged). */
  raw: unknown;
}

export interface CreateSessionInput {
  sessionId: string;
  orderNumber: string;
  amount: number;
  currency: 'BDT';
  method: OnlineMethod;
  customer: { name: string; phone: string; email: string | null };
  /** Where the gateway sends the browser back (our return endpoint). */
  returnUrl: string;
  /** Where the gateway posts its server-to-server notification. */
  ipnUrl: string;
  expiresAt: Date;
}

export interface ParsedCallback {
  /** Our session id. Callback data is only a hint: the status always comes from verify(). */
  sessionId: string;
  gatewayRef?: string;
  claimedStatus?: string;
  /** null = this callback kind is not signed by the gateway. */
  signatureValid: boolean | null;
  /** Unique per distinct notification (payment_events.dedupe_key). */
  dedupeKey: string;
  raw: unknown;
}

export interface CallbackRequest {
  query: Record<string, unknown>;
  body: unknown;
  headers: Record<string, string | string[] | undefined>;
}

export interface RefundInput {
  sessionId: string;
  gatewayRef: string | null;
  gatewayTxnId: string | null;
  amount: number;
  reason: string;
  /** Our refund id: gateways that support it must treat repeats as one refund. */
  idempotencyRef: string;
}

export interface RefundResult {
  status: 'processed' | 'pending' | 'failed';
  reference?: string;
  raw: unknown;
}

/** What the gateway knows about a refund we asked for (by our idempotencyRef). */
export interface RefundStatusResult {
  /** not_found = the gateway never received it: safe to send once more. */
  status: 'processed' | 'pending' | 'failed' | 'not_found';
  reference?: string;
  raw: unknown;
}

export interface RefundStatusInput {
  sessionId: string;
  gatewayRef: string | null;
  idempotencyRef: string;
}

/**
 * A payment gateway (mock now; SSLCommerz / bKash / Nagad later). Implementations never touch
 * the database: sessions, settlement and refunds live in the payments services.
 */
export interface PaymentGateway {
  readonly name: GatewayName;
  createSession(input: CreateSessionInput): Promise<{ redirectUrl: string; gatewayRef?: string }>;
  /** null when the request is not a callback of this gateway (missing session id). */
  parseCallback(kind: 'ipn' | 'return', request: CallbackRequest): ParsedCallback | null;
  verify(ref: { sessionId: string; gatewayRef: string | null }): Promise<VerifiedPayment>;
  refund(input: RefundInput): Promise<RefundResult>;
  /**
   * MANDATORY: the refund's state at the gateway. Checked before any repeat of refund(): a
   * refund whose answer was lost (timeout, crash) is never sent twice.
   */
  refundStatus(input: RefundStatusInput): Promise<RefundStatusResult>;
}

/** The gateway did not answer (down, timeout, 5xx). Never means "not paid". */
export class GatewayUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GatewayUnavailableError';
  }
}

/** Runs a gateway call with a deadline; any failure becomes GatewayUnavailableError. */
export async function gatewayCall<T>(work: () => Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new GatewayUnavailableError('gateway timeout')), timeoutMs);
    timer.unref();
  });
  try {
    return await Promise.race([work(), deadline]);
  } catch (error) {
    if (error instanceof GatewayUnavailableError) throw error;
    throw new GatewayUnavailableError((error as Error).message);
  } finally {
    clearTimeout(timer);
  }
}

/** Default deadlines (ms). Retry/pay verifies old sessions with the short one. */
export const GATEWAY_TIMEOUTS = {
  create: 10_000,
  verify: 10_000,
  quickVerify: 3_000,
  refund: 15_000,
} as const;
