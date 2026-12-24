import type { Prisma } from '../../generated/prisma/client.js';
import { isValidCacheTag } from './cache-tags.js';

/** Most tags the frontend accepts in one POST (src/app/api/revalidate/route.ts). */
export const REVALIDATE_BATCH = 64;

/**
 * Records storefront cache tags to revalidate. Call it INSIDE the transaction that makes the
 * change: the row commits with the change or not at all, so a crash between commit and POST
 * never loses it. Always a new row (never merged into a pending one), so a change made while a
 * POST is running is sent again by a later POST. After the commit, call
 * RevalidationService.kick() (a delay only; the periodic sweep sends it anyway).
 *
 * An invalid tag is a programming error (the frontend would answer 400 for the whole batch).
 */
export async function enqueueRevalidation(
  db: Prisma.TransactionClient,
  tags: Iterable<string>,
): Promise<string[]> {
  const unique = [...new Set(tags)].sort();
  if (!unique.length) return [];
  const invalid = unique.filter((tag) => !isValidCacheTag(tag));
  if (invalid.length) throw new Error(`Invalid cache tag(s): ${invalid.join(', ')}`);
  await db.revalidationOutbox.create({ data: { tags: unique } });
  return unique;
}
