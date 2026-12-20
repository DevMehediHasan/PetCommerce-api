// Copied from the frontend repo (src/types/common.ts) so the seed reproduces the mock shop exactly.
// Keep in sync by hand when the frontend mocks change. Seed data only — never imported by src/.

/**
 * Shared primitives. Every type in src/types mirrors a backend (NestJS) DTO 1:1 and must stay
 * JSON-serializable: ISO-8601 date strings, plain objects, no classes / Date / Map.
 */

/** UUID string (PostgreSQL uuid). */
export type ID = string;

/** ISO-8601 timestamp string, e.g. "2026-12-14T10:30:00.000Z". */
export type ISODateString = string;

/**
 * Money as an INTEGER number of poisha (1 taka = 100 poisha). ৳1,250.50 → 125050.
 * Never store or compute money as floating-point taka. Format only for display (formatPrice).
 */
export type Money = number;

export interface Paginated<T> {
  items: T[];
  /** 1-based page number. */
  page: number;
  pageSize: number;
  /** Total number of items across all pages. */
  total: number;
}

export interface PageQuery {
  page?: number;
  pageSize?: number;
}

/** Error body returned by the backend for every non-2xx response. */
export interface ApiErrorBody {
  /** Stable machine-readable code, e.g. "NOT_FOUND", "VALIDATION_FAILED", "OUT_OF_STOCK". */
  code: string;
  /** Human-readable message (safe to show to the user). */
  message: string;
  /** Extra info, e.g. field errors: { fieldErrors: { phone: ["Invalid phone"] } }. */
  details?: Record<string, unknown>;
}

export interface ImageAsset {
  url: string;
  alt: string;
  width: number;
  height: number;
}

export interface SeoMeta {
  title?: string;
  description?: string;
}
