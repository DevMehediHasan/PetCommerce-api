// Copied from the frontend repo (src/types/content.ts) so the seed reproduces the mock shop exactly.
// Keep in sync by hand when the frontend mocks change. Seed data only — never imported by src/.

import type { ProductListItem } from './catalog.js';
import type { ID, ImageAsset, ISODateString } from './common.js';

export type BannerPlacement = 'home_hero' | 'home_promo';

export interface Banner {
  id: ID;
  title: string;
  subtitle?: string;
  image: ImageAsset;
  /** Optional art-directed image for small screens. */
  mobileImage?: ImageAsset;
  href: string;
  ctaLabel?: string;
  placement: BannerPlacement;
  position: number;
  startsAt: ISODateString | null;
  endsAt: ISODateString | null;
  isActive: boolean;
}

export interface FlashSale {
  id: ID;
  title: string;
  startsAt: ISODateString;
  endsAt: ISODateString;
  productIds: ID[];
}

/** GET /promotions/flash-sale/active */
export interface FlashSaleDetail extends FlashSale {
  products: ProductListItem[];
}
