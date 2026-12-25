import type { PrismaClient } from '../../generated/prisma/client.js';
import { cacheTags, isValidCacheTag } from '../revalidation/cache-tags.js';

/** A Prisma client or interactive-transaction client (raw SQL is all this needs). */
export type RawSqlClient = Pick<PrismaClient, '$executeRaw' | '$queryRaw'>;

/**
 * Recomputes the denormalized product columns from their sources. The ONLY writer of:
 *
 * - variant_count, in_stock, listing_price, listing_compare_at_price, default_variant_id
 *   (from live variants: listing = cheapest in-stock variant, or cheapest overall when sold out;
 *   default = the is_default variant if in stock, else the first in-stock one, else null),
 * - rating_average (1 decimal, like the frontend mock) and rating_count (approved reviews),
 * - search_vector ('simple' config: Bangla + English text must not be stemmed): product name,
 *   brand name, the names of the category and its ancestors, tags — the same text the frontend
 *   mock searches. A category rename/move must recompute the products of its whole subtree.
 *
 * Callers run it in the SAME transaction as the change: variant/stock writes (catalog CRUD,
 * order create/cancel/expiry/restock), review approve/reject, product name/brand/tags/category edits, brand and category renames.
 * sold_count is NOT recomputed (historic counts): orders add on delivered, subtract on returned.
 *
 * `productIds` omitted = every product (seed, repair).
 *
 * `only: 'search'` (category/brand rename or move, tag rename/merge/delete): just search_vector.
 * The rows are locked first in id order, so two such writers (or one and an order) never
 * deadlock on overlapping products.
 *
 * `only: 'rating'` (review approve/reject): just rating_average / rating_count, from APPROVED
 * reviews only. Caller holds the product row lock, so parallel moderation stays exact.
 *
 * `only: 'stock'` (order create/cancel/expiry): just the variant-derived columns, and a row is
 * written (and locked) only when a value actually changes — every order touches its products,
 * so unchanged rows must not serialize concurrent orders. Callers pass ids SORTED (lock order:
 * variants → coupons → products, see orders/order-locks.ts).
 */
export async function recomputeProductAggregates(
  db: RawSqlClient,
  productIds?: readonly string[],
  options: { only?: 'stock' | 'search' | 'rating' } = {},
): Promise<number> {
  const ids = productIds ? [...productIds] : null;
  if (ids && !ids.length) return 0;
  if (options.only === 'stock') return recomputeStockColumns(db, ids);
  if (options.only === 'search') return recomputeSearchVector(db, ids);
  if (options.only === 'rating') return recomputeRating(db, ids);
  return db.$executeRaw`
    WITH target AS (
      SELECT id FROM products WHERE ${ids}::uuid[] IS NULL OR id = ANY(${ids}::uuid[])
    ),
    v AS (
      SELECT t.id AS product_id,
        count(pv.id)::int AS variant_count,
        coalesce(bool_or(pv.stock > 0), false) AS in_stock,
        (array_agg(pv.id ORDER BY (pv.stock > 0) DESC, pv.price, pv.position, pv.id)
          FILTER (WHERE pv.id IS NOT NULL))[1] AS listing_variant_id,
        (array_agg(pv.id ORDER BY pv.is_default DESC, pv.position, pv.id)
          FILTER (WHERE pv.stock > 0))[1] AS default_variant_id
      FROM target t
      LEFT JOIN product_variants pv ON pv.product_id = t.id AND pv.deleted_at IS NULL
      GROUP BY t.id
    ),
    r AS (
      SELECT t.id AS product_id,
        count(rv.id)::int AS rating_count,
        coalesce(round(avg(rv.rating)::numeric, 1), 0) AS rating_average
      FROM target t
      LEFT JOIN reviews rv ON rv.product_id = t.id AND rv.status = 'approved'
      GROUP BY t.id
    )
    UPDATE products p SET
      variant_count = v.variant_count,
      in_stock = v.in_stock,
      listing_price = lv.price,
      listing_compare_at_price = lv.compare_at_price,
      default_variant_id = v.default_variant_id,
      rating_count = r.rating_count,
      rating_average = r.rating_average,
      search_vector =
        setweight(to_tsvector('simple', p.name), 'A')
        || setweight(to_tsvector('simple',
             coalesce((SELECT b.name FROM brands b WHERE b.id = p.brand_id), '')), 'A')
        || setweight(to_tsvector('simple',
             coalesce((SELECT string_agg(a.name, ' ' ORDER BY a.path)
                         FROM categories c
                         JOIN categories a ON a.path = c.path OR starts_with(c.path, a.path || '/')
                        WHERE c.id = p.category_id), '')), 'B')
        || setweight(to_tsvector('simple', array_to_string(p.tags, ' ')), 'B')
    FROM v
    JOIN r ON r.product_id = v.product_id
    LEFT JOIN product_variants lv ON lv.id = v.listing_variant_id
    WHERE p.id = v.product_id`;
}

async function recomputeRating(db: RawSqlClient, ids: string[] | null): Promise<number> {
  return db.$executeRaw`
    WITH r AS (
      SELECT p.id AS product_id,
        count(rv.id)::int AS rating_count,
        coalesce(round(avg(rv.rating)::numeric, 1), 0) AS rating_average
      FROM products p
      LEFT JOIN reviews rv ON rv.product_id = p.id AND rv.status = 'approved'
      WHERE ${ids}::uuid[] IS NULL OR p.id = ANY(${ids}::uuid[])
      GROUP BY p.id
    )
    UPDATE products p SET rating_count = r.rating_count, rating_average = r.rating_average
    FROM r WHERE p.id = r.product_id`;
}

async function recomputeStockColumns(db: RawSqlClient, ids: string[] | null): Promise<number> {
  const changed = await db.$queryRaw<Array<{ slug: string; flipped: boolean }>>`
    WITH v AS (
      SELECT p.id AS product_id,
        count(pv.id)::int AS variant_count,
        coalesce(bool_or(pv.stock > 0), false) AS in_stock,
        (array_agg(pv.id ORDER BY (pv.stock > 0) DESC, pv.price, pv.position, pv.id)
          FILTER (WHERE pv.id IS NOT NULL))[1] AS listing_variant_id,
        (array_agg(pv.id ORDER BY pv.is_default DESC, pv.position, pv.id)
          FILTER (WHERE pv.stock > 0))[1] AS default_variant_id
      FROM products p
      LEFT JOIN product_variants pv ON pv.product_id = p.id AND pv.deleted_at IS NULL
      WHERE ${ids}::uuid[] IS NULL OR p.id = ANY(${ids}::uuid[])
      GROUP BY p.id
    ),
    n AS (
      SELECT v.*, lv.price AS listing_price, lv.compare_at_price AS listing_compare_at_price
      FROM v LEFT JOIN product_variants lv ON lv.id = v.listing_variant_id
    )
    UPDATE products p SET
      variant_count = n.variant_count,
      in_stock = n.in_stock,
      listing_price = n.listing_price,
      listing_compare_at_price = n.listing_compare_at_price,
      default_variant_id = n.default_variant_id
    FROM n
    WHERE p.id = n.product_id
      AND (p.variant_count, p.in_stock, p.listing_price, p.listing_compare_at_price,
           p.default_variant_id)
        IS DISTINCT FROM (n.variant_count, n.in_stock, n.listing_price,
           n.listing_compare_at_price, n.default_variant_id)
    RETURNING new.slug AS slug,
      (old.in_stock IS DISTINCT FROM new.in_stock AND new.status = 'active'
       AND new.deleted_at IS NULL) AS flipped`;
  await revalidateStockFlips(
    db,
    changed.filter((row) => row.flipped).map((row) => row.slug),
  );
  return changed.length;
}

/**
 * Storefront revalidation for stock changes ONLY when a live product's in_stock flips (sold
 * out / back in stock): one outbox row in the caller's transaction, nothing otherwise. Order
 * paths do not kick the queue (no Redis call inside checkout); the 10 s sweep sends it.
 */
async function revalidateStockFlips(db: RawSqlClient, slugs: string[]): Promise<void> {
  const tags = [
    cacheTags.products,
    ...slugs.map((slug) => cacheTags.product(slug)).filter((tag) => isValidCacheTag(tag)),
  ].sort();
  if (tags.length < 2) return;
  await db.$executeRaw`INSERT INTO revalidation_outbox (tags) VALUES (${tags}::text[])`;
}

/** The search_vector expression (same text as the full recompute above). */
async function recomputeSearchVector(db: RawSqlClient, ids: string[] | null): Promise<number> {
  if (ids) {
    await db.$queryRaw`
      SELECT id FROM products WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR NO KEY UPDATE`;
  }
  return db.$executeRaw`
    UPDATE products p SET
      search_vector =
        setweight(to_tsvector('simple', p.name), 'A')
        || setweight(to_tsvector('simple',
             coalesce((SELECT b.name FROM brands b WHERE b.id = p.brand_id), '')), 'A')
        || setweight(to_tsvector('simple',
             coalesce((SELECT string_agg(a.name, ' ' ORDER BY a.path)
                         FROM categories c
                         JOIN categories a ON a.path = c.path OR starts_with(c.path, a.path || '/')
                        WHERE c.id = p.category_id), '')), 'B')
        || setweight(to_tsvector('simple', array_to_string(p.tags, ' ')), 'B')
    WHERE ${ids}::uuid[] IS NULL OR p.id = ANY(${ids}::uuid[])`;
}
