// Copied from the frontend repo (src/mocks/coupons.ts) so the seed reproduces the mock shop exactly.
// Keep in sync by hand when the frontend mocks change. Seed data only — never imported by src/.

import type { Coupon } from '../../../../src/contract/types/index.js';

import { daysAgo, mockId, tk } from './utils.js';

export const coupons: Coupon[] = [
  {
    id: mockId('coupon:WELCOME10'),
    code: 'WELCOME10',
    description: '10% off your order (up to ৳200)',
    type: 'percentage',
    value: 10,
    minOrderAmount: tk(500),
    maxDiscount: tk(200),
    startsAt: daysAgo(90),
    endsAt: null,
    usageLimit: null,
    usedCount: 312,
    isActive: true,
  },
  {
    id: mockId('coupon:FLAT100'),
    code: 'FLAT100',
    description: '৳100 off orders over ৳1,000',
    type: 'fixed',
    value: tk(100),
    minOrderAmount: tk(1000),
    maxDiscount: null,
    startsAt: daysAgo(30),
    endsAt: null,
    usageLimit: 1000,
    usedCount: 87,
    isActive: true,
  },
  {
    id: mockId('coupon:FREESHIP'),
    code: 'FREESHIP',
    description: 'Free delivery on orders over ৳1,500',
    type: 'free_shipping',
    value: 0,
    minOrderAmount: tk(1500),
    maxDiscount: null,
    startsAt: daysAgo(60),
    endsAt: null,
    usageLimit: null,
    usedCount: 45,
    isActive: true,
  },
  {
    // Edge case: expired.
    id: mockId('coupon:EXPIRED20'),
    code: 'EXPIRED20',
    description: '20% off (expired)',
    type: 'percentage',
    value: 20,
    minOrderAmount: 0,
    maxDiscount: tk(500),
    startsAt: '2025-11-01T00:00:00.000Z',
    endsAt: '2026-01-01T00:00:00.000Z',
    usageLimit: null,
    usedCount: 1200,
    isActive: true,
  },
  {
    // Edge case: usage limit reached.
    id: mockId('coupon:LIMITED50'),
    code: 'LIMITED50',
    description: '৳50 off (limited)',
    type: 'fixed',
    value: tk(50),
    minOrderAmount: 0,
    maxDiscount: null,
    startsAt: daysAgo(10),
    endsAt: null,
    usageLimit: 100,
    usedCount: 100,
    isActive: true,
  },
];
