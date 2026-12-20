// Copied from the frontend repo (src/types/review.ts) so the seed reproduces the mock shop exactly.
// Keep in sync by hand when the frontend mocks change. Seed data only — never imported by src/.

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
