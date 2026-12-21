// Copied from the frontend repo (src/types/review.ts) — the API contract.
// Keep in sync by hand when the frontend types change. Response mappers return these shapes.

import type { ID, ImageAsset, ISODateString, PageQuery } from './common.js';

export type ReviewStatus = 'pending' | 'approved' | 'rejected';

export interface Review {
  id: ID;
  productId: ID;
  userId: ID | null;
  authorName: string;
  /** Integer 1–5. */
  rating: number;
  title?: string;
  body: string;
  images: ImageAsset[];
  isVerifiedPurchase: boolean;
  status: ReviewStatus;
  createdAt: ISODateString;
}

export interface ReviewSummary {
  productId: ID;
  average: number;
  count: number;
  /** Count per star: { 1: n, 2: n, 3: n, 4: n, 5: n } */
  distribution: Record<1 | 2 | 3 | 4 | 5, number>;
}

export interface ReviewQuery extends PageQuery {
  sort?: 'newest' | 'rating_desc' | 'rating_asc';
  rating?: number;
}

/* ─── Backend additions (not in the frontend yet; see the frontend change list) ─── */

/** POST /products/:productId/reviews (logged in) → 201 Review (status "pending"). */
export interface ReviewRequest {
  /** Integer 1–5. */
  rating: number;
  title?: string;
  body: string;
}

/** GET /me/reviews/eligibility?productId= */
export interface ReviewEligibility {
  canReview: boolean;
  /** Why not: no delivered order with this product yet, or already reviewed. */
  reason: 'not_purchased' | 'already_reviewed' | null;
  /** The customer's own review of this product (any status), if any. */
  review: Review | null;
}
