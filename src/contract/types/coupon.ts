// Copied from the frontend repo (src/types/coupon.ts) — the API contract.
// Keep in sync by hand when the frontend types change. Response mappers return these shapes.

import type { ID, ISODateString, Money } from './common.js';

export type CouponType = 'percentage' | 'fixed' | 'free_shipping';

export interface Coupon {
  id: ID;
  code: string;
  description: string;
  type: CouponType;
  /** percentage: whole percent (10 = 10%); fixed: Money (poisha); free_shipping: 0. */
  value: number;
  minOrderAmount: Money;
  /** Cap for percentage coupons; null = no cap. */
  maxDiscount: Money | null;
  startsAt: ISODateString;
  endsAt: ISODateString | null;
  usageLimit: number | null;
  usedCount: number;
  isActive: boolean;
}
