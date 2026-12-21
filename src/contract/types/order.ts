// Copied from the frontend repo (src/types/order.ts) — the API contract.
// Keep in sync by hand when the frontend types change. Response mappers return these shapes.

import type { CartLine } from './cart.js';
import type { AddressFields, AddressSnapshot } from './address.js';
import type { ID, ImageAsset, ISODateString, Money } from './common.js';

/**
 * Normal flow: pending → confirmed → packed → shipped → delivered.
 * Terminal side states: cancelled (before delivery), returned (after delivery).
 */
export type OrderStatus =
  'pending' | 'confirmed' | 'packed' | 'shipped' | 'delivered' | 'cancelled' | 'returned';

export type PaymentMethod = 'cod' | 'bkash' | 'nagad' | 'card';
export type PaymentStatus = 'unpaid' | 'pending' | 'paid' | 'failed' | 'refunded';

/** Snapshot of a purchased variant at order time. */
export interface OrderItem {
  id: ID;
  productId: ID;
  variantId: ID;
  productSlug: string;
  name: string;
  variantName: string;
  sku: string;
  image: ImageAsset | null;
  unitPrice: Money;
  quantity: number;
  lineTotal: Money;
}

export interface OrderStatusEvent {
  status: OrderStatus;
  at: ISODateString;
  note?: string;
}

/** Set once the parcel is handed to a courier. */
export interface CourierInfo {
  name: string;
  trackingNumber: string;
  /** Courier's public tracking page, if any. */
  trackingUrl: string | null;
}

export interface Order {
  id: ID;
  /** Human-friendly number shown to customers, e.g. "PS-250001". Not a secret. */
  orderNumber: string;
  userId: ID | null;
  status: OrderStatus;
  paymentMethod: PaymentMethod;
  paymentStatus: PaymentStatus;
  items: OrderItem[];
  subtotal: Money;
  discount: Money;
  shippingFee: Money;
  total: Money;
  couponCode: string | null;
  shippingAddress: AddressSnapshot;
  email: string | null;
  customerNote: string | null;
  courier: CourierInfo | null;
  statusHistory: OrderStatusEvent[];
  /**
   * Online payments only: an unpaid order is cancelled automatically after this moment (the
   * backend then releases its stock reservation). null for cash on delivery / once paid.
   */
  paymentDueAt: ISODateString | null;
  createdAt: ISODateString;
  updatedAt: ISODateString;
}

/** Row of GET /me/orders. */
export type OrderSummary = Pick<
  Order,
  | 'id'
  | 'orderNumber'
  | 'status'
  | 'paymentMethod'
  | 'paymentStatus'
  | 'paymentDueAt'
  | 'total'
  | 'createdAt'
> & {
  itemCount: number;
  /** Up to 3 item images for the list. */
  images: ImageAsset[];
};

/** GET /me/orders query. */
export interface AccountOrderQuery {
  status?: OrderStatus;
  page?: number;
  pageSize?: number;
}

/**
 * POST /orders request (+ `Idempotency-Key` header). Only variant IDs and quantities are
 * sent — never prices. The backend prices the items, applies the coupon and computes shipping.
 */
export interface CreateOrderRequest {
  items: CartLine[];
  shippingAddress: AddressFields;
  email?: string;
  customerNote?: string;
  paymentMethod: PaymentMethod;
  couponCode?: string;
  /** Proof of phone verification returned by the OTP step (required for cash on delivery). */
  phoneVerificationToken?: string;
  /** Cloudflare Turnstile token. */
  captchaToken?: string;
  /**
   * Backend addition: where the lines came from. "cart" (logged in) removes the ordered
   * quantities from the saved account cart once the order is placed (COD) or paid (online).
   * Default "buy_now" (saved cart untouched).
   */
  source?: 'cart' | 'buy_now';
  /**
   * Backend addition: the total the customer saw (CartQuote.total, poisha). When set and the
   * server's total differs, the order is refused with CART_CHANGED.
   */
  expectedTotal?: Money;
}

/** Online payment started for an order: the browser is sent to `redirectUrl` (the gateway). */
export interface PaymentSession {
  id: string;
  orderNumber: string;
  method: Exclude<PaymentMethod, 'cod'>;
  amount: Money;
  redirectUrl: string;
  expiresAt: ISODateString;
}

export interface CreateOrderResponse {
  order: Order;
  /**
   * Unguessable, order-scoped secret for the guest confirmation page
   * (/order/success?token=…). Only the customer who placed the order receives it.
   */
  accessToken: string;
  /** Present for online payment methods; null for cash on delivery. */
  payment: PaymentSession | null;
}

/** POST /orders/track. Both fields are required, so an order number alone reveals nothing. */
export interface TrackOrderRequest {
  orderNumber: string;
  phone: string;
}

/** Public tracking view: status only — no address, phone or item details. */
export interface OrderTracking {
  orderNumber: string;
  status: OrderStatus;
  paymentMethod: PaymentMethod;
  paymentStatus: PaymentStatus;
  itemCount: number;
  total: Money;
  courier: CourierInfo | null;
  statusHistory: OrderStatusEvent[];
  createdAt: ISODateString;
}
