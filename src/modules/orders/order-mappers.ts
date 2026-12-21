import { imageAsset, iso } from '../../contract/mappers.js';
import type {
  AddressSnapshot,
  Order,
  OrderStatusEvent,
  OrderSummary,
  OrderTracking,
} from '../../contract/types/index.js';
import type { Prisma } from '../../generated/prisma/client.js';

/** What every order response is built from. */
export const ORDER_INCLUDE = {
  items: { orderBy: { id: 'asc' } },
  statusEvents: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] },
} as const satisfies Prisma.OrderInclude;

export type OrderRow = Prisma.OrderGetPayload<{ include: typeof ORDER_INCLUDE }>;

const isOnline = (row: { paymentMethod: string }) => row.paymentMethod !== 'cod';

/** Shown only while an online order still waits for its payment. */
function paymentDueAt(row: OrderRow | Prisma.OrderGetPayload<object>): string | null {
  return row.paymentDueAt &&
    row.status === 'pending' &&
    isOnline(row) &&
    row.paymentStatus !== 'paid'
    ? iso(row.paymentDueAt)
    : null;
}

function statusHistory(row: OrderRow): OrderStatusEvent[] {
  return row.statusEvents.map((e) => ({
    status: e.status,
    at: iso(e.createdAt),
    ...(e.note ? { note: e.note } : {}),
  }));
}

function courier(row: OrderRow) {
  return row.courierName && row.trackingNumber
    ? { name: row.courierName, trackingNumber: row.trackingNumber, trackingUrl: row.trackingUrl }
    : null;
}

function address(value: unknown): AddressSnapshot {
  const a = (value ?? {}) as Record<string, unknown>;
  const text = (key: string) => (typeof a[key] === 'string' ? a[key] : '');
  return {
    fullName: text('fullName'),
    phone: text('phone'),
    divisionId: text('divisionId'),
    districtId: text('districtId'),
    areaId: text('areaId'),
    addressLine: text('addressLine'),
    ...(text('landmark') ? { landmark: text('landmark') } : {}),
    divisionName: text('divisionName'),
    districtName: text('districtName'),
    areaName: text('areaName'),
  };
}

/**
 * Customer-facing Order. Built field by field: staff-only columns (internal_note, customer_ip,
 * user_agent, cancelled_reason, phone_verified, source) never reach a customer.
 * discount = item_discount; shippingFee = shipping_fee − shipping_discount (approved mapping).
 */
export function toOrder(row: OrderRow): Order {
  return {
    id: row.id,
    orderNumber: row.orderNumber,
    userId: row.userId,
    status: row.status,
    paymentMethod: row.paymentMethod,
    paymentStatus: row.paymentStatus,
    items: row.items.map((i) => ({
      id: i.id,
      productId: i.productId,
      variantId: i.variantId,
      productSlug: i.productSlug,
      name: i.name,
      variantName: i.variantName,
      sku: i.sku,
      image: imageAsset(i.image),
      unitPrice: i.unitPrice,
      quantity: i.quantity,
      lineTotal: i.lineTotal,
    })),
    subtotal: row.subtotal,
    discount: row.itemDiscount,
    shippingFee: row.shippingFee - row.shippingDiscount,
    total: row.total,
    couponCode: row.couponCode,
    shippingAddress: address(row.shippingAddress),
    email: row.email,
    customerNote: row.customerNote,
    courier: courier(row),
    statusHistory: statusHistory(row),
    paymentDueAt: paymentDueAt(row),
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

export function toSummary(row: OrderRow): OrderSummary {
  return {
    id: row.id,
    orderNumber: row.orderNumber,
    status: row.status,
    paymentMethod: row.paymentMethod,
    paymentStatus: row.paymentStatus,
    paymentDueAt: paymentDueAt(row),
    total: row.total,
    createdAt: iso(row.createdAt),
    itemCount: row.items.reduce((sum, i) => sum + i.quantity, 0),
    images: row.items
      .map((i) => imageAsset(i.image))
      .filter((image) => image !== null)
      .slice(0, 3),
  };
}

/** Public tracking: status only — no address, phone or item details. */
export function toTracking(row: OrderRow): OrderTracking {
  return {
    orderNumber: row.orderNumber,
    status: row.status,
    paymentMethod: row.paymentMethod,
    paymentStatus: row.paymentStatus,
    itemCount: row.items.reduce((sum, i) => sum + i.quantity, 0),
    total: row.total,
    courier: courier(row),
    statusHistory: statusHistory(row),
    createdAt: iso(row.createdAt),
  };
}
