// Copied from the frontend repo (src/types/location.ts) so the seed reproduces the mock shop exactly.
// Keep in sync by hand when the frontend mocks change. Seed data only — never imported by src/.

import type { ID } from './common.js';

/** Shipping zone decides the delivery charge (see siteConfig.shipping). */
export type ShippingZone = 'inside_dhaka' | 'outside_dhaka';

export interface Division {
  id: ID;
  name: string;
}

export interface District {
  id: ID;
  divisionId: ID;
  name: string;
  /**
   * Zone for the whole district, or null when it depends on the area (e.g. Dhaka district:
   * city thanas are inside Dhaka, outer upazilas are not).
   */
  shippingZone: ShippingZone | null;
}

/** Thana / upazila / city area. */
export interface Area {
  id: ID;
  districtId: ID;
  name: string;
  shippingZone: ShippingZone;
}
