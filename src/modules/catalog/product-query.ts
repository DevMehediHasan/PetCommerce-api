import { z } from 'zod';

import type { ProductQuery, ProductSort } from '../../contract/types/index.js';
import {
  queryEnum,
  queryFlag,
  queryInt,
  queryList,
  queryText,
  uuidItem,
} from '../../core/http/query-params.js';

/**
 * GET /products and /products/facets query (the frontend's query-string.ts):
 *   page, pageSize, sort, category, q, brand=a,b, minPrice, maxPrice, minRating, inStock=1,
 *   featured=1, ids, tags, exclude, attr.<code>=v1,v2
 * Malformed values → 422; pageSize out of range is clamped (like the mock), page > 10000 is 422.
 * Unknown categories/brands/attribute codes are not errors: they simply match nothing.
 */

export const PRODUCT_SORTS = [
  'relevance',
  'newest',
  'price_asc',
  'price_desc',
  'rating',
  'best_selling',
] as const satisfies readonly ProductSort[];

export const MAX_PAGE = 10_000;
export const MAX_LIST_VALUES = 100;
export const MAX_ATTRIBUTE_FILTERS = 20;
const ATTR_PREFIX = 'attr.';
const ATTRIBUTE_CODE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

const attributeValues = queryList(MAX_LIST_VALUES);

export const productQuerySchema = z
  .looseObject({
    page: queryInt({ max: MAX_PAGE }),
    pageSize: queryInt(),
    sort: queryEnum(PRODUCT_SORTS),
    category: queryText(200),
    q: queryText(200),
    brand: queryList(MAX_LIST_VALUES),
    minPrice: queryInt(),
    maxPrice: queryInt(),
    minRating: queryInt({ max: 5 }),
    inStock: queryFlag(),
    featured: queryFlag(),
    ids: queryList(MAX_LIST_VALUES, uuidItem),
    tags: queryList(MAX_LIST_VALUES),
    exclude: queryList(MAX_LIST_VALUES, uuidItem),
  })
  .transform((raw, ctx): ProductQuery => {
    const attributes: Record<string, string[]> = {};
    const attrKeys = Object.keys(raw).filter((key) => key.startsWith(ATTR_PREFIX));
    if (attrKeys.length > MAX_ATTRIBUTE_FILTERS) {
      ctx.addIssue({
        code: 'custom',
        path: ['attr'],
        message: `At most ${MAX_ATTRIBUTE_FILTERS} attribute filters`,
      });
    }
    for (const key of attrKeys.slice(0, MAX_ATTRIBUTE_FILTERS)) {
      const code = key.slice(ATTR_PREFIX.length);
      if (!ATTRIBUTE_CODE.test(code)) {
        ctx.addIssue({ code: 'custom', path: [key], message: 'Invalid attribute code' });
        continue;
      }
      const values = attributeValues.safeParse(raw[key]);
      if (!values.success) {
        for (const issue of values.error.issues) {
          ctx.addIssue({ code: 'custom', path: [key], message: issue.message });
        }
      } else if (values.data) {
        attributes[code] = values.data;
      }
    }

    const query: ProductQuery = {};
    if (raw.page !== undefined) query.page = raw.page;
    if (raw.pageSize !== undefined) query.pageSize = raw.pageSize;
    if (raw.sort) query.sort = raw.sort;
    if (raw.category) query.category = raw.category;
    if (raw.q) query.search = raw.q;
    if (raw.brand) query.brands = raw.brand;
    if (raw.minPrice !== undefined) query.minPrice = raw.minPrice;
    if (raw.maxPrice !== undefined) query.maxPrice = raw.maxPrice;
    if (raw.minRating) query.minRating = raw.minRating;
    if (raw.inStock) query.inStock = true;
    if (raw.featured) query.featured = true;
    if (raw.ids) query.ids = raw.ids;
    if (raw.tags) query.tags = raw.tags;
    if (raw.exclude) query.exclude = raw.exclude;
    if (Object.keys(attributes).length) query.attributes = attributes;
    return query;
  });

/** GET /search/suggestions?q= */
export const suggestionsQuerySchema = z.object({ q: queryText(200) });

/** GET /products/:id/related?limit= (0–24, default 8). */
export const relatedQuerySchema = z.object({ limit: queryInt({ max: 1000 }) });
export const RELATED_DEFAULT_LIMIT = 8;
export const RELATED_MAX_LIMIT = 24;
