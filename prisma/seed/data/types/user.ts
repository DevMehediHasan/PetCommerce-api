// Copied from the frontend repo (src/types/user.ts) so the seed reproduces the mock shop exactly.
// Keep in sync by hand when the frontend mocks change. Seed data only — never imported by src/.

import type { ProductListItem } from './catalog.js';
import type { ID, ImageAsset, ISODateString } from './common.js';

export type UserRole = 'customer' | 'admin' | 'manager' | 'order_handler' | 'editor';

/** Roles that may access the admin panel (UI only — the backend enforces permissions). */
export type AdminRole = Exclude<UserRole, 'customer'>;

export interface User {
  id: ID;
  name: string;
  /** Normalized BD mobile number, 01XXXXXXXXX. */
  phone: string;
  email: string | null;
  avatar: ImageAsset | null;
  role: UserRole;
  /** The phone was proven by an OTP (lets cash-on-delivery orders to it skip the OTP step). */
  phoneVerified: boolean;
  /** A password is set (email + password login possible when an email is set too). */
  hasPassword: boolean;
  createdAt: ISODateString;
}

/**
 * The current session as the frontend sees it. The auth token itself lives in an httpOnly
 * cookie set by the backend and is never readable from JavaScript.
 */
export interface Session {
  user: User;
  expiresAt: ISODateString;
}

export interface Pet {
  id: ID;
  userId: ID;
  name: string;
  /**
   * Category this pet maps to (a category with `isPetType`, e.g. "Dog") — drives
   * recommendations. Pet types are data, never hardcoded.
   */
  typeCategoryId: ID;
  breed: string | null;
  /** yyyy-mm-dd. The age shown in the UI is derived from it. */
  birthDate: string | null;
  weightKg: number | null;
  photo: ImageAsset | null;
  createdAt: ISODateString;
}

/** POST /me/pets, PUT /me/pets/:id */
export interface PetRequest {
  name: string;
  typeCategoryId: ID;
  breed: string | null;
  birthDate: string | null;
  weightKg: number | null;
  /** From POST /uploads/pet-photo, or null for no photo. */
  photo: ImageAsset | null;
}

/** GET /me/pets/:id/recommendations — chosen by the backend from the pet's type and age. */
export interface PetRecommendations {
  /** Life stage derived from the birth date (an option of the "lifeStage" attribute), if known. */
  lifeStage: { value: string; label: string } | null;
  products: ProductListItem[];
}

export interface WishlistItem {
  productId: ID;
  addedAt: ISODateString;
}
