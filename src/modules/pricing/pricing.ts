import { formatPrice } from '../../contract/money.js';
import type {
  AppliedCoupon,
  CartItem,
  CartItemIssue,
  CartLine,
  ShippingZone,
} from '../../contract/types/index.js';
import type { PricingVariant } from '../catalog/products.service.js';

/**
 * Pure pricing (no I/O): the mock's quoteCart rules plus the approved coupon additions. Every
 * amount is integer poisha; nothing here uses floating point for money. Used by POST /cart/quote
 * (display) and by order create (the amounts that are charged).
 */

export interface PricingSettings {
  maxQuantityPerItem: number;
  /** null = no free shipping by order value. */
  freeShippingThreshold: number | null;
  zoneFees: Record<ShippingZone, number>;
}

/* ─── Lines ─── */

export interface PricedLines {
  /** Merged lines in first-seen order, priced (lines with an issue included, flagged). */
  items: CartItem[];
  unavailableVariantIds: string[];
  /** Purchasable lines only (no issue). */
  subtotal: number;
  itemCount: number;
}

export function priceLines(
  lines: readonly CartLine[],
  variants: ReadonlyMap<string, PricingVariant>,
  maxQuantityPerItem: number,
): PricedLines {
  const quantities = new Map<string, number>();
  for (const line of lines) {
    if (Number.isInteger(line.quantity) && line.quantity > 0) {
      quantities.set(line.variantId, (quantities.get(line.variantId) ?? 0) + line.quantity);
    }
  }
  const items: CartItem[] = [];
  const unavailableVariantIds: string[] = [];
  for (const [variantId, quantity] of quantities) {
    const v = variants.get(variantId);
    if (!v) {
      unavailableVariantIds.push(variantId);
      continue;
    }
    const issue: CartItemIssue | null =
      v.stock <= 0
        ? 'out_of_stock'
        : quantity > v.stock
          ? 'insufficient_stock'
          : quantity > maxQuantityPerItem
            ? 'exceeds_limit'
            : null;
    items.push({
      variantId,
      productId: v.productId,
      productSlug: v.productSlug,
      name: v.productName,
      variantName: v.variantName,
      sku: v.sku,
      image: v.image,
      unitPrice: v.price,
      compareAtPrice: v.compareAtPrice,
      quantity,
      lineTotal: v.price * quantity,
      stock: v.stock,
      maxQuantity: Math.min(v.stock, maxQuantityPerItem),
      issue,
    });
  }
  const purchasable = items.filter((i) => !i.issue);
  return {
    items,
    unavailableVariantIds,
    subtotal: purchasable.reduce((sum, i) => sum + i.lineTotal, 0),
    itemCount: purchasable.reduce((sum, i) => sum + i.quantity, 0),
  };
}

/* ─── Coupons ─── */

export interface CouponRecord {
  id: string;
  code: string;
  description: string;
  type: 'percentage' | 'fixed' | 'free_shipping';
  /** percentage: whole percent; fixed: poisha. */
  value: number;
  minOrderAmount: number;
  maxDiscount: number | null;
  startsAt: Date;
  endsAt: Date | null;
  usageLimit: number | null;
  usedCount: number;
  perCustomerLimit: number | null;
  firstOrderOnly: boolean;
  isActive: boolean;
}

/** What we know about the customer (null = unknown guest: per-customer rules not checked yet). */
export interface CouponCustomerFacts {
  usedByCustomer: number;
  hasPreviousOrder: boolean;
}

export interface CouponError {
  code: string;
  message: string;
}

export type CouponOutcome =
  | { ok: true; coupon: CouponRecord; itemDiscount: number; freeShipping: boolean }
  | { ok: false; error: CouponError };

/** Half-up rounding of subtotal × percent / 100 in integers (= the mock's Math.round). */
export function percentOf(amount: number, percent: number): number {
  return Math.floor((amount * percent + 50) / 100);
}

/**
 * The mock's checks in its order (invalid → expired → limit → minimum), then the approved
 * per-customer limit and first-order-only rules.
 */
export function evaluateCoupon(
  coupon: CouponRecord | null,
  subtotal: number,
  now: Date,
  customer: CouponCustomerFacts | null,
): CouponOutcome {
  const fail = (code: string, message: string): CouponOutcome => ({
    ok: false,
    error: { code, message },
  });
  if (!coupon || !coupon.isActive) return fail('COUPON_INVALID', 'This coupon code is not valid.');
  if (coupon.startsAt > now || (coupon.endsAt && coupon.endsAt < now)) {
    return fail('COUPON_EXPIRED', 'This coupon has expired.');
  }
  if (coupon.usageLimit !== null && coupon.usedCount >= coupon.usageLimit) {
    return fail('COUPON_LIMIT_REACHED', 'This coupon has reached its usage limit.');
  }
  if (subtotal < coupon.minOrderAmount) {
    return fail(
      'COUPON_MIN_ORDER',
      `Add ${formatPrice(coupon.minOrderAmount - subtotal)} more to use this coupon.`,
    );
  }
  if (customer) {
    if (coupon.perCustomerLimit !== null && customer.usedByCustomer >= coupon.perCustomerLimit) {
      return fail('COUPON_ALREADY_USED', 'You have already used this coupon.');
    }
    if (coupon.firstOrderOnly && customer.hasPreviousOrder) {
      return fail('COUPON_FIRST_ORDER_ONLY', 'This coupon is only for your first order.');
    }
  }
  const itemDiscount =
    coupon.type === 'percentage'
      ? Math.min(percentOf(subtotal, coupon.value), coupon.maxDiscount ?? Number.MAX_SAFE_INTEGER)
      : coupon.type === 'fixed'
        ? Math.min(coupon.value, subtotal)
        : 0;
  return { ok: true, coupon, itemDiscount, freeShipping: coupon.type === 'free_shipping' };
}

/* ─── Totals ─── */

export interface Totals {
  subtotal: number;
  itemCount: number;
  itemDiscount: number;
  /** Real zone fee (null until the zone is known). */
  shippingFee: number | null;
  /** Waived part of the fee (free shipping by coupon or order value). */
  shippingDiscount: number;
  /** subtotal − itemDiscount + shippingFee − shippingDiscount (shipping 0 while unknown). */
  total: number;
  freeShippingRemaining: number | null;
  /** Item discount + the shipping waived only because of the coupon (coupon_redemptions). */
  couponDiscount: number;
}

export function computeTotals(
  lines: Pick<PricedLines, 'subtotal' | 'itemCount'>,
  coupon: Extract<CouponOutcome, { ok: true }> | null,
  zone: ShippingZone | null | undefined,
  settings: PricingSettings,
): Totals {
  const { subtotal, itemCount } = lines;
  const threshold = settings.freeShippingThreshold;
  const freeByValue = threshold !== null && subtotal >= threshold;
  const free = freeByValue || coupon?.freeShipping === true;
  const fee = itemCount === 0 ? 0 : zone ? settings.zoneFees[zone] : null;
  const shippingDiscount = fee !== null && free ? fee : 0;
  const itemDiscount = Math.min(coupon?.itemDiscount ?? 0, subtotal);
  return {
    subtotal,
    itemCount,
    itemDiscount,
    shippingFee: fee,
    shippingDiscount,
    total: subtotal - itemDiscount + (fee ?? 0) - shippingDiscount,
    freeShippingRemaining:
      itemCount === 0 || threshold === null ? null : Math.max(0, threshold - subtotal),
    couponDiscount: itemDiscount + (coupon?.freeShipping && !freeByValue ? shippingDiscount : 0),
  };
}

export function appliedCoupon(
  outcome: Extract<CouponOutcome, { ok: true }>,
  totals: Totals,
): AppliedCoupon {
  return {
    code: outcome.coupon.code,
    description: outcome.coupon.description,
    discount: totals.itemDiscount,
    freeShipping: outcome.freeShipping,
  };
}
