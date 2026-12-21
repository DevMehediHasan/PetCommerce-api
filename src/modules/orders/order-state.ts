import type { OrderStatus } from '../../contract/types/index.js';

/**
 * Order status state machine: pending → confirmed → packed → shipped → delivered, cancelled
 * before shipping, returned after delivery. Every status write goes through assertTransition.
 */
export const ORDER_TRANSITIONS: Readonly<Record<OrderStatus, readonly OrderStatus[]>> = {
  pending: ['confirmed', 'cancelled'],
  confirmed: ['packed', 'cancelled'],
  packed: ['shipped', 'cancelled'],
  shipped: ['delivered'],
  delivered: ['returned'],
  cancelled: [],
  returned: [],
};

export function canTransition(from: OrderStatus, to: OrderStatus): boolean {
  return ORDER_TRANSITIONS[from].includes(to);
}

export function assertTransition(from: OrderStatus, to: OrderStatus): void {
  if (!canTransition(from, to)) throw new Error(`Invalid order transition ${from} → ${to}`);
}

/** Customers may cancel only a pending order that is not paid (the mock's rule). */
export function customerCanCancel(order: { status: OrderStatus; paymentStatus: string }): boolean {
  return order.status === 'pending' && order.paymentStatus !== 'paid';
}
