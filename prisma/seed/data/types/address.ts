// Copied from the frontend repo (src/types/address.ts) so the seed reproduces the mock shop exactly.
// Keep in sync by hand when the frontend mocks change. Seed data only — never imported by src/.

import type { ID } from './common.js';

export type AddressLabel = 'home' | 'office' | 'other';

/** Address fields shared by saved addresses and order snapshots. */
export interface AddressFields {
  fullName: string;
  /** Normalized BD mobile number, 01XXXXXXXXX. */
  phone: string;
  divisionId: ID;
  districtId: ID;
  areaId: ID;
  /** House, road, block … */
  addressLine: string;
  landmark?: string;
}

/** Copy stored on an order (names resolved, so it survives location data changes). */
export interface AddressSnapshot extends AddressFields {
  divisionName: string;
  districtName: string;
  areaName: string;
}

/** Saved address in the account (GET /me/addresses). Location names are resolved by the API. */
export interface Address extends AddressSnapshot {
  id: ID;
  userId: ID;
  label: AddressLabel;
  isDefault: boolean;
}

/** POST /me/addresses, PUT /me/addresses/:id */
export interface AddressRequest extends AddressFields {
  label: AddressLabel;
  isDefault: boolean;
}
