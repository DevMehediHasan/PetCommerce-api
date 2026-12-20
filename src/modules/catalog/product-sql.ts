import type { ProductQuery, ProductSort } from '../../contract/types/index.js';
import { Prisma } from '../../generated/prisma/client.js';
import type { SearchPlan } from '../search/search.service.js';
import type { Taxonomy } from './taxonomy.js';

/**
 * SQL for the product listing, facets and suggestions over `products p` — the same filters and
 * sorts as the frontend mock (src/lib/api/mock/catalog.ts). Uses the live partial indexes
 * (status = 'active' AND deleted_at IS NULL).
 */

/** A filter left out for disjunctive facet counts (the mock's `skip`). */
export type FilterKey = 'brands' | 'price' | `attr:${string}`;

export interface ResolvedQuery {
  query: ProductQuery;
  /** Visible categories (the shop never shows products outside them). */
  visibleCategoryIds: string[];
  /** null = no category filter; [] = unknown category (matches nothing). */
  categoryIds: string[] | null;
  search: SearchPlan | null;
  /** Per attribute code: matching option ids, or null when the code is unknown. */
  attributeFilters: Array<{ code: string; optionIds: string[] | null }>;
}

export function resolveQuery(
  query: ProductQuery,
  taxonomy: Taxonomy,
  search: SearchPlan | null,
): ResolvedQuery {
  let categoryIds: string[] | null = null;
  if (query.category) {
    const category = taxonomy.categoryBySlug(query.category);
    categoryIds = category ? taxonomy.descendantIds(category) : [];
  }
  const attributeFilters = Object.entries(query.attributes ?? {})
    .filter(([, values]) => values.length > 0)
    .map(([code, values]) => {
      const attribute = taxonomy.attributeByCode.get(code);
      return {
        code,
        optionIds: attribute
          ? attribute.options.filter((o) => values.includes(o.value)).map((o) => o.id)
          : null,
      };
    });
  return {
    query,
    visibleCategoryIds: taxonomy.visibleIds,
    categoryIds,
    search,
    attributeFilters,
  };
}

/** Products (live variants included) having any of the options. */
export function hasAnyOption(optionIds: string[]): Prisma.Sql {
  return Prisma.sql`(
    EXISTS (SELECT 1 FROM product_attribute_values pav
            WHERE pav.product_id = p.id AND pav.option_id = ANY(${optionIds}::uuid[]))
    OR EXISTS (SELECT 1 FROM variant_attribute_values vav
               JOIN product_variants pv ON pv.id = vav.variant_id AND pv.deleted_at IS NULL
               WHERE pv.product_id = p.id AND vav.option_id = ANY(${optionIds}::uuid[])))`;
}

/** Live, visible products — the scope every public product query starts from. */
export function liveProducts(visibleCategoryIds: string[]): Prisma.Sql {
  return Prisma.sql`p.status = 'active' AND p.deleted_at IS NULL
    AND p.category_id = ANY(${visibleCategoryIds}::uuid[])`;
}

export interface WhereOptions {
  skip?: FilterKey;
  /** Facets pick their attributes from the query without the attribute filters. */
  ignoreAttributes?: boolean;
}

export function productWhere(resolved: ResolvedQuery, options: WhereOptions = {}): Prisma.Sql {
  const { query } = resolved;
  const { skip, ignoreAttributes } = options;
  const parts: Prisma.Sql[] = [liveProducts(resolved.visibleCategoryIds)];

  if (resolved.categoryIds) {
    parts.push(Prisma.sql`p.category_id = ANY(${resolved.categoryIds}::uuid[])`);
  }
  if (query.search) {
    parts.push(resolved.search ? resolved.search.where : Prisma.sql`FALSE`);
  }
  if (skip !== 'brands' && query.brands?.length) {
    parts.push(Prisma.sql`p.brand_id IN (
      SELECT b.id FROM brands b WHERE b.slug = ANY(${query.brands}::text[]) AND b.deleted_at IS NULL)`);
  }
  if (skip !== 'price') {
    if (query.minPrice !== undefined) {
      parts.push(Prisma.sql`coalesce(p.listing_price, 0) >= ${query.minPrice}`);
    }
    if (query.maxPrice !== undefined) {
      parts.push(Prisma.sql`coalesce(p.listing_price, 0) <= ${query.maxPrice}`);
    }
  }
  if (query.minRating) parts.push(Prisma.sql`p.rating_average >= ${query.minRating}`);
  if (query.inStock) parts.push(Prisma.sql`p.in_stock`);
  if (query.featured) parts.push(Prisma.sql`p.is_featured`);
  if (query.ids?.length) parts.push(Prisma.sql`p.id = ANY(${query.ids}::uuid[])`);
  if (query.exclude?.length) parts.push(Prisma.sql`NOT (p.id = ANY(${query.exclude}::uuid[]))`);
  if (query.tags?.length) parts.push(Prisma.sql`p.tags && ${query.tags}::text[]`);
  if (!ignoreAttributes) {
    for (const filter of resolved.attributeFilters) {
      if (skip === `attr:${filter.code}`) continue;
      // OR within one attribute, AND across attributes; an unknown code matches nothing.
      parts.push(filter.optionIds?.length ? hasAnyOption(filter.optionIds) : Prisma.sql`FALSE`);
    }
  }
  return Prisma.join(parts, ' AND ');
}

/** The mock's default: relevance when searching, otherwise best selling. */
export function effectiveSort(query: ProductQuery): ProductSort {
  return query.sort ?? (query.search ? 'relevance' : 'best_selling');
}

/** ORDER BY for a sort; ties end with newest first, then id (stable pages). */
export function productOrderBy(query: ProductQuery, search: SearchPlan | null): Prisma.Sql {
  const tie = Prisma.sql`p.created_at DESC, p.id`;
  switch (effectiveSort(query)) {
    case 'newest':
      return Prisma.sql`p.created_at DESC, p.id`;
    case 'price_asc':
      return Prisma.sql`coalesce(p.listing_price, 0) ASC, ${tie}`;
    case 'price_desc':
      return Prisma.sql`coalesce(p.listing_price, 0) DESC, ${tie}`;
    case 'rating':
      return Prisma.sql`p.rating_average DESC, p.rating_count DESC, ${tie}`;
    case 'relevance':
      if (search) return Prisma.sql`${search.score} DESC, p.sold_count DESC, ${tie}`;
      return Prisma.sql`p.is_featured DESC, p.sold_count DESC, ${tie}`;
    case 'best_selling':
      // In-stock first so sold-out items don't dominate the top of listings.
      return Prisma.sql`p.in_stock DESC, p.sold_count DESC, ${tie}`;
  }
}
