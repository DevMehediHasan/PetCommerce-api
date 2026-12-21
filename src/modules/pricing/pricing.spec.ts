import { describe, expect, it } from 'vitest';

import type { PricingVariant } from '../catalog/products.service.js';
import {
  computeTotals,
  type CouponRecord,
  evaluateCoupon,
  percentOf,
  priceLines,
  type PricingSettings,
} from './pricing.js';

const settings: PricingSettings = {
  maxQuantityPerItem: 10,
  freeShippingThreshold: 200_000,
  zoneFees: { inside_dhaka: 6_000, outside_dhaka: 12_000 },
};

const variant = (id: string, price: number, stock: number): PricingVariant => ({
  variantId: id,
  productId: `p-${id}`,
  productSlug: `slug-${id}`,
  productName: `Product ${id}`,
  variantName: '1 kg',
  sku: `SKU-${id}`,
  price,
  compareAtPrice: null,
  stock,
  image: null,
});
const variants = new Map([
  ['a', variant('a', 45_050, 20)],
  ['b', variant('b', 10_000, 2)],
  ['c', variant('c', 5_000, 0)],
  ['d', variant('d', 1_000, 100)],
]);

const coupon = (over: Partial<CouponRecord> = {}): CouponRecord => ({
  id: 'c1',
  code: 'TEST',
  description: 'Test',
  type: 'percentage',
  value: 10,
  minOrderAmount: 0,
  maxDiscount: null,
  startsAt: new Date('2026-01-01T00:00:00Z'),
  endsAt: null,
  usageLimit: null,
  usedCount: 0,
  perCustomerLimit: null,
  firstOrderOnly: false,
  isActive: true,
  ...over,
});
const now = new Date('2026-12-21T06:00:00Z');

describe('priceLines', () => {
  it('merges duplicates, flags issues, totals only purchasable lines', () => {
    const priced = priceLines(
      [
        { variantId: 'a', quantity: 1 },
        { variantId: 'b', quantity: 3 },
        { variantId: 'x', quantity: 1 },
        { variantId: 'c', quantity: 1 },
        { variantId: 'd', quantity: 11 },
        { variantId: 'a', quantity: 1 },
      ],
      variants,
      10,
    );
    expect(priced.unavailableVariantIds).toEqual(['x']);
    expect(priced.items.map((i) => [i.variantId, i.quantity, i.issue, i.maxQuantity])).toEqual([
      ['a', 2, null, 10],
      ['b', 3, 'insufficient_stock', 2],
      ['c', 1, 'out_of_stock', 0],
      ['d', 11, 'exceeds_limit', 10],
    ]);
    expect(priced.subtotal).toBe(90_100);
    expect(priced.itemCount).toBe(2);
    expect(priced.items[0]!.lineTotal).toBe(90_100);
  });
});

describe('evaluateCoupon', () => {
  it('rounds percentages half-up in integer poisha and caps at maxDiscount', () => {
    expect(percentOf(12_345, 10)).toBe(1_235); // 1234.5 → 1235
    expect(percentOf(12_344, 10)).toBe(1_234);
    expect(percentOf(99, 15)).toBe(15); // 14.85 → 15
    const capped = evaluateCoupon(coupon({ maxDiscount: 20_000 }), 500_000, now, null);
    expect(capped).toMatchObject({ ok: true, itemDiscount: 20_000 });
    const fixed = evaluateCoupon(coupon({ type: 'fixed', value: 50_000 }), 30_000, now, null);
    expect(fixed).toMatchObject({ ok: true, itemDiscount: 30_000 });
    const ship = evaluateCoupon(coupon({ type: 'free_shipping', value: 0 }), 1, now, null);
    expect(ship).toMatchObject({ ok: true, itemDiscount: 0, freeShipping: true });
  });

  it('checks in the mock order, then per-customer and first-order rules', () => {
    const code = (c: CouponRecord | null, subtotal = 100_000, facts = null as never) =>
      (evaluateCoupon(c, subtotal, now, facts) as { error?: { code: string } }).error?.code;
    expect(code(null)).toBe('COUPON_INVALID');
    expect(code(coupon({ isActive: false }))).toBe('COUPON_INVALID');
    expect(code(coupon({ startsAt: new Date('2027-01-01Z') }))).toBe('COUPON_EXPIRED');
    expect(code(coupon({ endsAt: new Date('2026-12-01Z') }))).toBe('COUPON_EXPIRED');
    expect(code(coupon({ usageLimit: 5, usedCount: 5 }))).toBe('COUPON_LIMIT_REACHED');
    const min = evaluateCoupon(coupon({ minOrderAmount: 150_050 }), 100_000, now, null);
    expect(min).toEqual({
      ok: false,
      error: { code: 'COUPON_MIN_ORDER', message: 'Add ৳500.50 more to use this coupon.' },
    });
    const once = coupon({ perCustomerLimit: 1 });
    expect(code(once, 100_000, { usedByCustomer: 1, hasPreviousOrder: false } as never)).toBe(
      'COUPON_ALREADY_USED',
    );
    expect(code(once)).toBeUndefined(); // unknown guest: checked at order time
    const first = coupon({ firstOrderOnly: true });
    expect(code(first, 100_000, { usedByCustomer: 0, hasPreviousOrder: true } as never)).toBe(
      'COUPON_FIRST_ORDER_ONLY',
    );
  });
});

describe('computeTotals', () => {
  const lines = { subtotal: 150_000, itemCount: 3 };

  it('zone fee, threshold on the pre-discount subtotal, waived shipping as shippingDiscount', () => {
    expect(computeTotals(lines, null, 'outside_dhaka', settings)).toMatchObject({
      shippingFee: 12_000,
      shippingDiscount: 0,
      total: 162_000,
      freeShippingRemaining: 50_000,
    });
    const rich = computeTotals({ subtotal: 200_000, itemCount: 1 }, null, 'inside_dhaka', settings);
    expect(rich).toMatchObject({ shippingFee: 6_000, shippingDiscount: 6_000, total: 200_000 });
    expect(rich.couponDiscount).toBe(0);
    expect(computeTotals(lines, null, null, settings)).toMatchObject({
      shippingFee: null,
      total: 150_000,
    });
    expect(computeTotals({ subtotal: 0, itemCount: 0 }, null, null, settings)).toMatchObject({
      shippingFee: 0,
      freeShippingRemaining: null,
    });
    const noThreshold = { ...settings, freeShippingThreshold: null };
    expect(
      computeTotals(lines, null, 'inside_dhaka', noThreshold).freeShippingRemaining,
    ).toBeNull();
  });

  it('coupon discount: item discount + shipping waived only because of the coupon', () => {
    const pct = evaluateCoupon(coupon(), lines.subtotal, now, null);
    const ship = evaluateCoupon(coupon({ type: 'free_shipping', value: 0 }), 1, now, null);
    if (!pct.ok || !ship.ok) throw new Error('unexpected');
    const withPct = computeTotals(lines, pct, 'inside_dhaka', settings);
    expect(withPct).toMatchObject({ itemDiscount: 15_000, total: 141_000, couponDiscount: 15_000 });
    const withShip = computeTotals(lines, ship, 'outside_dhaka', settings);
    expect(withShip).toMatchObject({
      shippingDiscount: 12_000,
      total: 150_000,
      couponDiscount: 12_000,
    });
    const both = computeTotals({ subtotal: 250_000, itemCount: 1 }, ship, 'inside_dhaka', settings);
    expect(both.couponDiscount).toBe(0); // free by order value anyway
  });
});
