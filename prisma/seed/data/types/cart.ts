// Copied from the frontend repo (src/types/cart.ts) so the seed reproduces the mock shop exactly.
// Keep in sync by hand when the frontend mocks change. Seed data only — never imported by src/.

import type { ID, ImageAsset, Money } from './common.js';
import type { ShippingZone } from './location.js';

/** The ONLY cart data persisted on the client. Everything else comes from the API. */
export interface CartLine {
  variantId: ID;
  quantity: number;
}

/**
 * out_of_stock: nothing left. insufficient_stock: fewer units than requested.
 * exceeds_limit: more than the per-order limit (siteConfig.orderLimits).
 */
export type CartItemIssue = 'out_of_stock' | 'insufficient_stock' | 'exceeds_limit';

/** A cart line priced by the server. */
export interface CartItem {
  variantId: ID;
  productId: ID;
  productSlug: string;
  name: string;
  variantName: string;
  sku: string;
  image: ImageAsset | null;
  unitPrice: Money;
  compareAtPrice: Money | null;
  quantity: number;
  lineTotal: Money;
  /** Units available right now. */
  stock: number;
  /** Max quantity the customer may order (min of stock and per-order limit). */
  maxQuantity: number;
  issue: CartItemIssue | null;
}

export interface AppliedCoupon {
  code: string;
  description: string;
  discount: Money;
  freeShipping: boolean;
}

/** POST /cart/quote request. */
export interface CartQuoteRequest {
  items: CartLine[];
  couponCode?: string;
  shippingZone?: ShippingZone;
}

/**
 * POST /cart/quote response. DISPLAY ONLY — the backend recalculates every amount when the
 * order is placed and rejects it if anything changed.
 */
export interface CartQuote {
  /** Lines that can be priced. Lines with an `issue` are excluded from the totals. */
  items: CartItem[];
  /** Requested variants that no longer exist / are not for sale — remove them from the cart. */
  unavailableVariantIds: ID[];
  /** Total units across purchasable lines. */
  itemCount: number;
  subtotal: Money;
  discount: Money;
  /** null until a shipping zone is known. */
  shippingFee: Money | null;
  total: Money;
  coupon: AppliedCoupon | null;
  /** Set when the requested coupon could not be applied. */
  couponError: { code: string; message: string } | null;
  /** Amount still needed for free shipping, null if not applicable. */
  freeShippingRemaining: Money | null;
}
