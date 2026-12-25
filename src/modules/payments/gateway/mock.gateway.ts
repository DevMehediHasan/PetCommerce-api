import { createHmac, randomBytes } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';

import { InjectEnv } from '../../../core/config/config.module.js';
import type { Env } from '../../../core/config/env.js';
import { API_PREFIX } from '../../../core/http/api-prefix.js';
import { InjectRedis } from '../../../core/redis/redis.module.js';
import { digestsEqual } from '../../../core/security/hashing.js';
import { type Clock, InjectClock } from '../../../core/time/clock.js';
import {
  type CallbackRequest,
  type CreateSessionInput,
  GatewayUnavailableError,
  type ParsedCallback,
  type PaymentGateway,
  type RefundInput,
  type RefundResult,
  type RefundStatusInput,
  type RefundStatusResult,
  type VerifiedPayment,
} from './payment-gateway.js';

export type MockOutcome = 'success' | 'failed' | 'cancelled';

interface MockState {
  amount: number;
  currency: string;
  status: 'pending' | 'paid' | 'failed' | 'cancelled';
  txnId?: string;
  paidAt?: string;
}

/** Mock gateway state lives this long (longer than any verification window). */
const STATE_TTL_SECONDS = 3 * 24 * 3600;
const stateKey = (sessionId: string) => `mockpay:s:${sessionId}`;
const VERIFY_DOWN_KEY = 'mockpay:verify-down';
const CREATE_FAIL_KEY = 'mockpay:create-fail';
const refundKey = (ref: string) => `mockpay:r:${ref}`;
/** Simulations for the next N refund calls (tests and the dev page). */
const REFUND_KEYS = {
  /** The refund is made, then the answer is lost (timeout). */
  lostAnswer: 'mockpay:refund-lost-answer',
  /** The gateway is down before doing anything. */
  down: 'mockpay:refund-down',
  /** The gateway refuses the refund. */
  refuse: 'mockpay:refund-refuse',
  /** refundStatus() cannot be asked. */
  statusDown: 'mockpay:refund-status-down',
  /** Counters: refund() calls, refunds actually paid out. */
  calls: 'mockpay:refund-calls',
  paidOut: 'mockpay:refund-paid-out',
} as const;

interface MockRefund {
  status: 'processed' | 'failed';
  amount: number;
  reference: string;
}

/** Decrements a "fail the next N calls" counter; true when this call must fail. */
const TAKE_FAILURE = `
local n = tonumber(redis.call('GET', KEYS[1]) or '0')
if n > 0 then redis.call('DECR', KEYS[1]) return 1 end
return 0`;

/**
 * Development gateway: a simulated payment page (MockGatewayController) + this state in Redis.
 * Behaves like a real one where it matters: its callbacks are only hints, verify() is the
 * truth, its IPN is HMAC-signed, an old session stays payable at the "gateway" even after we
 * superseded it, and it can be told to be down (verify / create) for the next N calls.
 */
@Injectable()
export class MockGateway implements PaymentGateway {
  readonly name = 'mock' as const;
  private readonly signingKey: Buffer;

  constructor(
    @InjectRedis() private readonly redis: Redis,
    @InjectEnv() env: Env,
    @InjectClock() private readonly clock: Clock,
  ) {
    this.signingKey = createHmac('sha256', env.HASH_PEPPER).update('mock-gateway-ipn').digest();
  }

  async createSession(input: CreateSessionInput) {
    if (await this.takeFailure(CREATE_FAIL_KEY)) {
      throw new GatewayUnavailableError('mock gateway: create failed (simulated)');
    }
    const state: MockState = { amount: input.amount, currency: input.currency, status: 'pending' };
    await this.redis.set(stateKey(input.sessionId), JSON.stringify(state), 'EX', STATE_TTL_SECONDS);
    return {
      redirectUrl: `/${API_PREFIX}/payments/mock/${encodeURIComponent(input.sessionId)}`,
      gatewayRef: `mock-${input.sessionId}`,
    };
  }

  parseCallback(kind: 'ipn' | 'return', request: CallbackRequest): ParsedCallback | null {
    const source = (
      kind === 'ipn' ? request.body : { ...request.query, ...(request.body as object) }
    ) as Record<string, unknown> | undefined;
    const sessionId = typeof source?.session === 'string' ? source.session : null;
    if (!sessionId) return null;
    const status = typeof source?.status === 'string' ? source.status : '';
    const txnId = typeof source?.txnId === 'string' ? source.txnId : '';
    const signature = typeof source?.signature === 'string' ? source.signature : '';
    return {
      sessionId,
      claimedStatus: status || undefined,
      signatureValid:
        kind === 'ipn' ? digestsEqual(signature, this.sign(sessionId, status, txnId)) : null,
      dedupeKey:
        kind === 'ipn'
          ? `${sessionId}:${status}:${txnId}`
          : `${sessionId}:${randomBytes(8).toString('hex')}`,
      raw: { session: sessionId, status, txnId },
    };
  }

  async verify(ref: { sessionId: string }): Promise<VerifiedPayment> {
    if (await this.takeFailure(VERIFY_DOWN_KEY)) {
      throw new GatewayUnavailableError('mock gateway: verify unavailable (simulated)');
    }
    const state = await this.state(ref.sessionId);
    if (!state) {
      return {
        status: 'not_found',
        sessionId: ref.sessionId,
        amount: 0,
        currency: 'BDT',
        raw: null,
      };
    }
    return {
      status: state.status,
      sessionId: ref.sessionId,
      amount: state.amount,
      currency: state.currency,
      ...(state.txnId ? { gatewayTxnId: state.txnId } : {}),
      ...(state.paidAt ? { paidAt: new Date(state.paidAt) } : {}),
      raw: state,
    };
  }

  /**
   * Idempotent by idempotencyRef like a real gateway: asking again for the same refund returns
   * the first outcome and never pays out twice.
   */
  async refund(input: RefundInput): Promise<RefundResult> {
    await this.count(REFUND_KEYS.calls);
    if (await this.takeFailure(REFUND_KEYS.down)) {
      throw new GatewayUnavailableError('mock gateway: refund unavailable (simulated)');
    }
    const existing = await this.refundState(input.idempotencyRef);
    if (existing) {
      return { status: existing.status, reference: existing.reference, raw: existing };
    }
    const refused = await this.takeFailure(REFUND_KEYS.refuse);
    const state: MockRefund = {
      status: refused ? 'failed' : 'processed',
      amount: input.amount,
      reference: `MOCKRF-${input.idempotencyRef.slice(0, 8).toUpperCase()}`,
    };
    await this.redis.set(
      refundKey(input.idempotencyRef),
      JSON.stringify(state),
      'EX',
      STATE_TTL_SECONDS,
    );
    if (!refused) await this.count(REFUND_KEYS.paidOut);
    if (await this.takeFailure(REFUND_KEYS.lostAnswer)) {
      throw new GatewayUnavailableError('mock gateway: refund answer lost (simulated timeout)');
    }
    return { status: state.status, reference: state.reference, raw: state };
  }

  async refundStatus(input: RefundStatusInput): Promise<RefundStatusResult> {
    if (await this.takeFailure(REFUND_KEYS.statusDown)) {
      throw new GatewayUnavailableError('mock gateway: refund status unavailable (simulated)');
    }
    const state = await this.refundState(input.idempotencyRef);
    if (!state) return { status: 'not_found', raw: null };
    return { status: state.status, reference: state.reference, raw: state };
  }

  /** Simulation: the next N refund calls (lost answer, down, refused) or status checks fail. */
  async failNextRefunds(
    kind: 'lostAnswer' | 'down' | 'refuse' | 'statusDown',
    count: number,
  ): Promise<void> {
    await this.redis.set(REFUND_KEYS[kind], String(count), 'EX', 3600);
  }

  /** Tests: refund() calls made and refunds actually paid out (since the last reset). */
  async refundCounters(): Promise<{ calls: number; paidOut: number }> {
    const [calls, paidOut] = await this.redis.mget(REFUND_KEYS.calls, REFUND_KEYS.paidOut);
    return { calls: Number(calls ?? 0), paidOut: Number(paidOut ?? 0) };
  }

  private async refundState(ref: string): Promise<MockRefund | null> {
    let value: string | null;
    try {
      value = await this.redis.get(refundKey(ref));
    } catch (error) {
      throw new GatewayUnavailableError((error as Error).message);
    }
    return value ? (JSON.parse(value) as MockRefund) : null;
  }

  private async count(key: string): Promise<void> {
    try {
      await this.redis.incr(key);
    } catch {
      // counters are for tests only
    }
  }

  /* ─── Simulation (the dev page and tests) ─────────────────────────────── */

  /** The customer finished at the "gateway". A paid session never changes again. */
  async complete(
    sessionId: string,
    outcome: MockOutcome,
    overrides: Partial<Pick<MockState, 'amount' | 'currency' | 'txnId'>> = {},
  ): Promise<MockState | null> {
    const state = await this.state(sessionId);
    if (!state || state.status === 'paid') return state;
    const next: MockState = {
      ...state,
      ...overrides,
      status: outcome === 'success' ? 'paid' : outcome,
      ...(outcome === 'success'
        ? {
            txnId: overrides.txnId ?? `MOCK${randomBytes(6).toString('hex').toUpperCase()}`,
            paidAt: this.clock.now().toISOString(),
          }
        : {}),
    };
    await this.redis.set(stateKey(sessionId), JSON.stringify(next), 'EX', STATE_TTL_SECONDS);
    return next;
  }

  /** Overwrites the gateway state as is (tests: e.g. a paid session later reported failed). */
  async forceState(sessionId: string, state: MockState): Promise<void> {
    await this.redis.set(stateKey(sessionId), JSON.stringify(state), 'EX', STATE_TTL_SECONDS);
  }

  /** The signed IPN body the gateway would post for the session's current state. */
  async ipnBody(sessionId: string): Promise<Record<string, string> | null> {
    const state = await this.state(sessionId);
    if (!state) return null;
    const status = state.status;
    const txnId = state.txnId ?? '';
    return { session: sessionId, status, txnId, signature: this.sign(sessionId, status, txnId) };
  }

  async failNextVerifies(count: number): Promise<void> {
    await this.redis.set(VERIFY_DOWN_KEY, String(count), 'EX', 3600);
  }

  async failNextCreates(count: number): Promise<void> {
    await this.redis.set(CREATE_FAIL_KEY, String(count), 'EX', 3600);
  }

  async state(sessionId: string): Promise<MockState | null> {
    let value: string | null;
    try {
      value = await this.redis.get(stateKey(sessionId));
    } catch (error) {
      throw new GatewayUnavailableError((error as Error).message);
    }
    return value ? (JSON.parse(value) as MockState) : null;
  }

  private sign(sessionId: string, status: string, txnId: string): string {
    return createHmac('sha256', this.signingKey)
      .update(`${sessionId}|${status}|${txnId}`)
      .digest('hex');
  }

  private async takeFailure(key: string): Promise<boolean> {
    try {
      return (await this.redis.eval(TAKE_FAILURE, 1, key)) === 1;
    } catch (error) {
      throw new GatewayUnavailableError((error as Error).message);
    }
  }
}
