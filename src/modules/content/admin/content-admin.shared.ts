import { z } from 'zod';

import { plainText } from '../../catalog/admin/admin-products.shared.js';

export {
  fieldError,
  imageInputSchema,
  isUniqueViolation,
  notFound,
  type Tx,
  versionConflict,
  versionSchema,
} from '../../catalog/admin/admin-catalog.shared.js';

/** Plain text (never HTML): control characters removed, trimmed, length-checked. */
export const plain = (max: number, min = 1) =>
  z
    .string()
    .transform(plainText)
    .pipe(
      z
        .string()
        .min(min, min === 1 ? 'Required' : `At least ${min} characters`)
        .max(max, `At most ${max} characters`),
    );

/**
 * A storefront link (banner/CTA): a site path ("/shop/dog", never "//host" or "/\host") or an
 * https:// URL. javascript:, data:, http: and anything else is refused.
 */
export function isSafeLink(value: string): boolean {
  // eslint-disable-next-line no-control-regex -- control characters make a link unsafe
  if (/[\s\u0000-\u001f\u007f\\]/.test(value)) return false;
  if (value.startsWith('/')) return !value.startsWith('//');
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && url.hostname !== '';
  } catch {
    return false;
  }
}

export const linkSchema = z
  .string()
  .trim()
  .min(1, 'Required')
  .max(500, 'At most 500 characters')
  .refine(isSafeLink, 'Use a site path starting with "/" or an https:// link');

/** ISO 8601 date-time with an offset ("2027-01-01T00:00:00+06:00") → Date. */
export const dateTime = z.iso
  .datetime({ offset: true, error: 'Use an ISO date-time with a time zone' })
  .transform((value) => new Date(value));

export const position = z.int().min(0).max(10_000);

export const iso = (date: Date | null): string | null => (date ? date.toISOString() : null);
