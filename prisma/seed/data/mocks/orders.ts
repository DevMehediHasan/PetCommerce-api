// Copied from the frontend repo (src/mocks/orders.ts) so the seed reproduces the mock shop exactly.
// Keep in sync by hand when the frontend mocks change. Seed data only — never imported by src/.

import type {
  AddressSnapshot,
  CourierInfo,
  Order,
  OrderItem,
  OrderStatus,
  OrderStatusEvent,
  PaymentMethod,
  PaymentStatus,
} from '../../../../src/contract/types/index.js';

import { siteConfig } from '../site.js';

import { products } from './products.js';
import { daysAgo, mockId } from './utils.js';

/**
 * Demo orders for the tracking page and the demo account (mock only). Track with phone DEMO_ORDER_PHONE and one of
 * the order numbers below, e.g. PS-250101 (shipped, with courier tracking number).
 */
export const DEMO_ORDER_PHONE = '01712345678';

const demoAddress: AddressSnapshot = {
  fullName: 'Demo Customer',
  phone: DEMO_ORDER_PHONE,
  divisionId: mockId('division:Dhaka'),
  districtId: mockId('district:Dhaka'),
  areaId: mockId('area:Dhaka:Dhanmondi'),
  addressLine: 'House 12, Road 5',
  divisionName: 'Dhaka',
  districtName: 'Dhaka',
  areaName: 'Dhanmondi',
};

function demoItems(orderNumber: string, lines: Array<[slug: string, quantity: number]>) {
  return lines.flatMap(([slug, quantity]): OrderItem[] => {
    const product = products.find((p) => p.slug === slug);
    const variant = product?.variants[0];
    if (!product || !variant) return [];
    return [
      {
        id: mockId(`order-item:${orderNumber}:${variant.id}`),
        productId: product.id,
        variantId: variant.id,
        productSlug: product.slug,
        name: product.name,
        variantName: variant.name,
        sku: variant.sku,
        image: variant.image ?? product.images[0] ?? null,
        unitPrice: variant.price,
        quantity,
        lineTotal: variant.price * quantity,
      },
    ];
  });
}

function demoOrder(input: {
  orderNumber: string;
  daysOld: number;
  status: OrderStatus;
  history: OrderStatus[];
  paymentMethod: PaymentMethod;
  paymentStatus: PaymentStatus;
  lines: Array<[string, number]>;
  courier?: CourierInfo;
}): Order {
  const items = demoItems(input.orderNumber, input.lines);
  const subtotal = items.reduce((sum, i) => sum + i.lineTotal, 0);
  const shippingFee =
    subtotal >= siteConfig.shipping.freeShippingThreshold
      ? 0
      : siteConfig.shipping.zones.inside_dhaka.charge;
  const statusHistory: OrderStatusEvent[] = input.history.map((status, index) => ({
    status,
    at: daysAgo(input.daysOld - index, -index * 3),
  }));
  return {
    id: mockId(`order:${input.orderNumber}`),
    orderNumber: input.orderNumber,
    userId: null,
    status: input.status,
    paymentMethod: input.paymentMethod,
    paymentStatus: input.paymentStatus,
    items,
    subtotal,
    discount: 0,
    shippingFee,
    total: subtotal + shippingFee,
    couponCode: null,
    shippingAddress: demoAddress,
    email: null,
    customerNote: null,
    courier: input.courier ?? null,
    statusHistory,
    paymentDueAt: null,
    createdAt: statusHistory[0]!.at,
    updatedAt: statusHistory.at(-1)!.at,
  };
}

export const demoOrders: Order[] = [
  demoOrder({
    orderNumber: 'PS-250101',
    daysOld: 4,
    status: 'shipped',
    history: ['pending', 'confirmed', 'packed', 'shipped'],
    paymentMethod: 'bkash',
    paymentStatus: 'paid',
    lines: [
      ['royal-canin-mini-adult-dry-dog-food', 1],
      ['pedigree-adult-chicken-vegetables-dry-dog-food', 2],
    ],
    courier: { name: 'Express Courier (demo)', trackingNumber: 'EC-7781-2290', trackingUrl: null },
  }),
  demoOrder({
    orderNumber: 'PS-250102',
    daysOld: 12,
    status: 'delivered',
    history: ['pending', 'confirmed', 'packed', 'shipped', 'delivered'],
    paymentMethod: 'cod',
    paymentStatus: 'paid',
    lines: [['royal-canin-maxi-puppy-dry-dog-food', 1]],
    courier: { name: 'Express Courier (demo)', trackingNumber: 'EC-6610-0412', trackingUrl: null },
  }),
  demoOrder({
    orderNumber: 'PS-250103',
    daysOld: 2,
    status: 'cancelled',
    history: ['pending', 'cancelled'],
    paymentMethod: 'cod',
    paymentStatus: 'unpaid',
    lines: [['pedigree-puppy-milk-chicken-dry-dog-food', 1]],
  }),
  demoOrder({
    orderNumber: 'PS-250104',
    daysOld: 20,
    status: 'returned',
    history: ['pending', 'confirmed', 'packed', 'shipped', 'delivered', 'returned'],
    paymentMethod: 'cod',
    paymentStatus: 'refunded',
    lines: [['drools-puppy-starter-chicken-egg-dry-dog-food', 1]],
    courier: { name: 'Express Courier (demo)', trackingNumber: 'EC-5502-7731', trackingUrl: null },
  }),
  demoOrder({
    orderNumber: 'PS-250105',
    daysOld: 0,
    status: 'pending',
    history: ['pending'],
    paymentMethod: 'cod',
    paymentStatus: 'unpaid',
    lines: [['whiskas-adult-ocean-fish-dry-cat-food', 1]],
  }),
];

/**
 * Demo account (mock only). Log in with the phone + OTP 123456, or with the email + password.
 * Its order history includes the demo orders above (same phone).
 */
export const DEMO_USER = {
  name: 'Demo Customer',
  phone: DEMO_ORDER_PHONE,
  email: 'demo@petshop.test',
  password: 'demo12345',
} as const;
