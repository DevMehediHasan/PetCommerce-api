import { describe, expect, it } from 'vitest';

import type { OrderStatus } from '../../contract/types/index.js';
import { assertTransition, canTransition, customerCanCancel } from './order-state.js';

const ALL: OrderStatus[] = [
  'pending',
  'confirmed',
  'packed',
  'shipped',
  'delivered',
  'cancelled',
  'returned',
];

describe('order state machine', () => {
  it('allows exactly the forward flow, cancel before shipping, return after delivery', () => {
    const allowed = ALL.flatMap((from) =>
      ALL.filter((to) => canTransition(from, to)).map((to) => `${from}→${to}`),
    );
    expect(allowed).toEqual([
      'pending→confirmed',
      'pending→cancelled',
      'confirmed→packed',
      'confirmed→cancelled',
      'packed→shipped',
      'packed→cancelled',
      'shipped→delivered',
      'delivered→returned',
    ]);
    expect(() => assertTransition('cancelled', 'pending')).toThrow(/cancelled → pending/);
    expect(() => assertTransition('delivered', 'cancelled')).toThrow();
  });

  it('customers cancel only pending, unpaid orders', () => {
    expect(customerCanCancel({ status: 'pending', paymentStatus: 'unpaid' })).toBe(true);
    expect(customerCanCancel({ status: 'pending', paymentStatus: 'failed' })).toBe(true);
    expect(customerCanCancel({ status: 'pending', paymentStatus: 'paid' })).toBe(false);
    expect(customerCanCancel({ status: 'confirmed', paymentStatus: 'unpaid' })).toBe(false);
  });
});
