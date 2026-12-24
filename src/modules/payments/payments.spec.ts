import { describe, expect, it } from 'vitest';

import { mockGatewayRoutesEnabled } from './mock-gateway.controller.js';
import { outcomeOf } from './payment-callbacks.service.js';
import type { SettleResult } from './payment-settlement.service.js';

describe('mock gateway routes', () => {
  it('exist only outside production with PAYMENT_GATEWAY=mock', () => {
    expect(mockGatewayRoutesEnabled({ NODE_ENV: 'development', PAYMENT_GATEWAY: 'mock' })).toBe(
      true,
    );
    expect(mockGatewayRoutesEnabled({ NODE_ENV: 'test', PAYMENT_GATEWAY: 'mock' })).toBe(true);
    expect(mockGatewayRoutesEnabled({ NODE_ENV: 'production', PAYMENT_GATEWAY: 'mock' })).toBe(
      false,
    );
  });
});

describe('return outcome', () => {
  const base = { payment: {} as never, order: { status: 'confirmed' } as never };
  const cancelled = { payment: {} as never, order: { status: 'cancelled' } as never };
  it('maps every settle result to a fixed frontend page', () => {
    const cases: Array<[SettleResult, string]> = [
      [{ kind: 'paid', first: true, ...base }, 'success'],
      [{ kind: 'paid', first: false, ...base }, 'success'],
      [{ kind: 'paid', first: false, ...cancelled }, 'processing'],
      [{ kind: 'failed', ...base }, 'failed'],
      [{ kind: 'cancelled', ...base }, 'cancelled'],
      [{ kind: 'pending', ...base }, 'processing'],
      [{ kind: 'not_found' }, 'failed'],
      [{ kind: 'revived', ...base }, 'success'],
      [{ kind: 'refund', reason: 'duplicate_payment', ...base }, 'success'],
      [{ kind: 'refund', reason: 'late_payment', ...base }, 'processing'],
      [{ kind: 'refund', reason: 'amount_mismatch', ...base }, 'failed'],
      [{ kind: 'review', reason: 'txn_conflict', ...base }, 'processing'],
      [{ kind: 'review', reason: 'currency_mismatch', ...base }, 'processing'],
    ];
    for (const [result, outcome] of cases) expect(outcomeOf(result)).toBe(outcome);
  });
});
