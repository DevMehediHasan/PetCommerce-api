import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { z } from 'zod';

import { seedDemo } from '../../prisma/seed/demo.js';
import { API_PREFIX, createApp } from '../../src/bootstrap.js';
import type { Product, ProductQuery, ProductSort } from '../../src/contract/types/index.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { createTestPrisma, truncateAll } from '../helpers/db.js';
import { TEST_INTERNAL_API_KEY, testEnv } from '../helpers/test-env.js';
import * as refBlog from './reference/blog.js';
import * as ref from './reference/catalog.js';
import * as refClient from './reference/client.js';
import {
  attributes,
  blogCategories,
  blogPosts,
  brands,
  categories,
  districts,
  divisions,
  MOCK_ANCHOR,
  products,
} from './reference/mocks.js';
import * as schema from './schemas.js';
import { sanitizeContentHtml } from '../../src/modules/content/admin/html-sanitizer.js';

/**
 * Contract test: the real API against the frontend's own mock backend (reference copies of
 * src/lib/api/mock/*), both over the same seeded mock data, with "now" pinned to the mock's
 * anchor date. Most endpoints must match EXACTLY; listings must match in total, item set,
 * every item's content and the sort-key order (ties may be broken differently).
 */

let app: NestExpressApplication;
let prisma: PrismaClient;

/** Drops undefined (what JSON would) so mock objects compare with response bodies. */
const json = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

async function get(path: string, query: Record<string, string | number> = {}, status = 200) {
  const response = await request(app.getHttpServer())
    .get(`/${API_PREFIX}${path}`)
    .query(query)
    // The trusted-internal bypass keeps this many requests clear of the per-IP limits.
    .set('X-Internal-Key', TEST_INTERNAL_API_KEY);
  expect(response.status, `${path} ${JSON.stringify(query)}`).toBe(status);
  return response.body as unknown;
}

function parse<T extends z.ZodType>(schemaOf: T, body: unknown): z.output<T> {
  const result = schemaOf.safeParse(body);
  if (!result.success) throw new Error(`Schema mismatch: ${result.error.message}`);
  return result.data;
}

/** ProductQuery → query params (the frontend's productQueryToSearchParams). */
function params(query: ProductQuery): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  const set = (key: string, value: string | number | undefined) => {
    if (value !== undefined && value !== '') out[key] = value;
  };
  set('page', query.page);
  set('pageSize', query.pageSize);
  set('sort', query.sort);
  set('category', query.category);
  set('q', query.search?.trim());
  set('brand', query.brands?.join(','));
  set('minPrice', query.minPrice);
  set('maxPrice', query.maxPrice);
  set('minRating', query.minRating);
  if (query.inStock) out.inStock = '1';
  if (query.featured) out.featured = '1';
  set('ids', query.ids?.join(','));
  set('tags', query.tags?.join(','));
  set('exclude', query.exclude?.join(','));
  for (const [code, values] of Object.entries(query.attributes ?? {})) {
    set(`attr.${code}`, values.join(','));
  }
  return out;
}

const productById = new Map(products.map((p) => [p.id, p]));
const activeProducts = products.filter((p) => p.status === 'active');

/** The mock's sort key per product (equal keys = ties the mock breaks by array order). */
function sortKey(query: ProductQuery): (p: Product) => unknown[] {
  const sort: ProductSort = query.sort ?? (query.search ? 'relevance' : 'best_selling');
  const terms = (query.search ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  const price = (p: Product) => ref.toListItem(p).price;
  const inStock = (p: Product) => p.variants.some((v) => v.stock > 0);
  const score = (p: Product) => {
    const name = p.name.toLowerCase();
    return terms.reduce((s, t) => s + (name.startsWith(t) ? 3 : name.includes(t) ? 2 : 1), 0);
  };
  switch (sort) {
    case 'newest':
      return (p) => [p.createdAt];
    case 'price_asc':
    case 'price_desc':
      return (p) => [price(p)];
    case 'rating':
      return (p) => [p.ratingAverage, p.ratingCount];
    case 'relevance':
      return terms.length ? (p) => [score(p), p.soldCount] : (p) => [p.isFeatured, p.soldCount];
    case 'best_selling':
      return (p) => [inStock(p), p.soldCount];
  }
}

/** Every page of a listing (pageSize 60). */
async function fetchAll(query: ProductQuery) {
  const items: Array<z.output<typeof schema.productListItem>> = [];
  let total = 0;
  for (let page = 1; page <= 20; page++) {
    const body = parse(
      schema.paginated(schema.productListItem),
      await get('/products', params({ ...query, page, pageSize: 60 })),
    );
    total = body.total;
    items.push(...body.items);
    if (items.length >= total || !body.items.length) break;
  }
  return { items, total };
}

beforeAll(async () => {
  prisma = createTestPrisma();
  await truncateAll(prisma);
  await seedDemo(prisma);
  app = await createApp(testEnv(), { clock: { now: () => new Date(MOCK_ANCHOR) } });
  await app.init();
}, 120_000);

afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});

describe('categories, brands, attributes (exact)', () => {
  it('GET /attributes', async () => {
    const body = parse(schema.attribute.array(), await get('/attributes'));
    expect(body).toEqual(json(ref.listAttributes()));
  });

  it('GET /categories and /categories/tree', async () => {
    expect(parse(schema.category.array(), await get('/categories'))).toEqual(
      json(ref.listCategories()),
    );
    expect(parse(schema.categoryNode.array(), await get('/categories/tree'))).toEqual(
      json(ref.getCategoryTree()),
    );
  });

  it('GET /categories/by-path for every category, 404 for a wrong ancestry', async () => {
    const active = categories.filter((c) => c.isActive);
    for (const c of active) {
      const expected = json(ref.getCategoryByPath(pathOf(c.id)));
      const body = parse(
        schema.categoryDetail,
        await get('/categories/by-path', { path: pathOf(c.id) }),
      );
      expect(body).toEqual(expected);
    }
    const leaf = active.find((c) => c.parentId)!;
    const body = parse(
      schema.errorBody,
      await get('/categories/by-path', { path: `cat/${leaf.slug}x` }, 404),
    );
    expect(body).toEqual({ code: 'NOT_FOUND', message: 'Category not found' });
    await get('/categories/by-path', { path: leaf.slug }, 404); // not the full path
  });

  it('GET /brands and /brands/:slug', async () => {
    expect(parse(schema.brand.array(), await get('/brands'))).toEqual(json(ref.listBrands()));
    for (const b of brands) {
      expect(parse(schema.brand, await get(`/brands/${b.slug}`))).toEqual(
        json(ref.getBrand(b.slug)),
      );
    }
    expect(await get('/brands/no-such-brand', {}, 404)).toEqual({
      code: 'NOT_FOUND',
      message: 'Brand not found',
    });
  });
});

function pathOf(categoryId: string): string {
  const byId = new Map(categories.map((c) => [c.id, c]));
  const slugs: string[] = [];
  let current = byId.get(categoryId);
  while (current) {
    slugs.unshift(current.slug);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  return slugs.join('/');
}

/**
 * Known difference: multiselect optionIds come in the attribute's option order (the mock keeps
 * the order its data listed them in). Specifications are identical either way.
 */
function normalizeOptionOrder<T>(product: T): T {
  const sortIds = (values: Array<{ optionIds?: string[] }>) =>
    values.map((v) => (v.optionIds ? { ...v, optionIds: [...v.optionIds].sort() } : v));
  const p = product as { attributes: []; variants: Array<{ attributes: [] }> };
  return {
    ...p,
    attributes: sortIds(p.attributes),
    variants: p.variants.map((v) => ({ ...v, attributes: sortIds(v.attributes) })),
  } as T;
}

/** Known difference (B1 decision): seeded reviews have no user (user_id null). */
function seededReviews<T extends { items: Array<{ userId: string | null }> }>(page: T): T {
  return { ...page, items: page.items.map((r) => ({ ...r, userId: null })) };
}

describe('products (exact)', () => {
  it('GET /products/:slug for every product; non-active → 404', async () => {
    for (const p of products) {
      if (p.status !== 'active') {
        expect(await get(`/products/${p.slug}`, {}, 404)).toEqual({
          code: 'NOT_FOUND',
          message: 'Product not found',
        });
        continue;
      }
      const body = parse(schema.productDetail, await get(`/products/${p.slug}`));
      expect(normalizeOptionOrder(body)).toEqual(
        normalizeOptionOrder(json(ref.getProduct(p.slug))),
      );
    }
    await get('/products/no-such-product', {}, 404);
  });

  it('GET /products/:id/related: same items and order keys as the mock', async () => {
    for (const p of activeProducts) {
      for (const limit of [4, 8]) {
        const body = parse(
          schema.productListItem.array(),
          await get(`/products/${p.id}/related`, { limit }),
        );
        const expected = ref.getRelatedProducts(p.id, limit);
        const key = (id: string) => {
          const other = productById.get(id)!;
          return JSON.stringify([other.categoryId === p.categoryId, other.soldCount]);
        };
        expect(body.map((i) => key(i.id))).toEqual(expected.map((i) => key(i.id)));
        // Items present in both must be identical; tie-breaks may pick different ones at the cut.
        for (const item of body) {
          expect(item).toEqual(json(ref.toListItem(productById.get(item.id)!)));
        }
      }
    }
    await get('/products/00000000-0000-4000-8000-000000000000/related', { limit: 4 }, 404);
  });

  it('GET /products/:id/reviews and /reviews/summary', async () => {
    for (const p of products) {
      const summary = parse(schema.reviewSummary, await get(`/products/${p.id}/reviews/summary`));
      expect(summary).toEqual(json(ref.reviewSummary(p.id)));
    }
    const withReviews = [...activeProducts]
      .sort((a, b) => b.ratingCount - a.ratingCount)
      .slice(0, 5);
    for (const p of withReviews) {
      for (const sort of [undefined, 'newest', 'rating_desc', 'rating_asc'] as const) {
        for (const rating of [undefined, 5, 4, 1]) {
          for (const page of [1, 2]) {
            const query = {
              page,
              pageSize: 4,
              ...(sort ? { sort } : {}),
              ...(rating ? { rating } : {}),
            };
            const body = parse(
              schema.paginated(schema.review),
              await get(`/products/${p.id}/reviews`, query),
            );
            expect(body).toEqual(seededReviews(json(ref.listReviews(p.id, query))));
          }
        }
      }
    }
    // Unknown product: empty, like the mock.
    expect(await get('/products/not-a-uuid/reviews')).toEqual({
      items: [],
      page: 1,
      pageSize: 10,
      total: 0,
    });
  });
});

/** Listing queries compared with the mock (built from the seeded data). */
function listingQueries(): ProductQuery[] {
  const sorts: ProductSort[] = [
    'relevance',
    'newest',
    'price_asc',
    'price_desc',
    'rating',
    'best_selling',
  ];
  const [b1, b2] = ref.listBrands();
  const tag = activeProducts.flatMap((p) => p.tags)[0]!;
  const someIds = activeProducts.slice(0, 5).map((p) => p.id);
  return [
    {},
    ...sorts.map((sort) => ({ sort })),
    { category: 'dog' },
    { category: 'cat', sort: 'price_asc' },
    { category: 'dog-food' },
    { category: 'dog-dry-food', sort: 'newest' },
    { category: 'home-living' },
    { category: 'no-such-category' },
    { brands: [b1!.slug] },
    { brands: [b1!.slug, b2!.slug], sort: 'price_desc' },
    { brands: ['no-such-brand'] },
    { minPrice: 50_000, maxPrice: 300_000 },
    { minRating: 4 },
    { inStock: true },
    { featured: true },
    { tags: [tag] },
    { ids: someIds, sort: 'newest' },
    { exclude: someIds },
    { attributes: { lifeStage: ['adult'] } },
    { category: 'dog', attributes: { lifeStage: ['adult', 'senior'], breedSize: ['small'] } },
    { attributes: { noSuchAttribute: ['x'] } },
    { category: 'dog-food', brands: [b1!.slug], minPrice: 10_000, sort: 'rating' },
    { search: 'dog food' },
    { search: 'royal' },
    { search: 'cat', sort: 'price_asc' },
    { search: 'toy', category: 'dog' },
    { search: 'zzzz-nothing' },
  ];
}

describe('GET /products listing (total, item set, item content, sort-key order)', () => {
  for (const query of listingQueries()) {
    it(JSON.stringify(query), async () => {
      const { items, total } = await fetchAll(query);
      const expected = ref.listProducts({ ...query, page: 1, pageSize: 1000 });
      expect(total).toBe(expected.total);
      expect(items.map((i) => i.id).sort()).toEqual(expected.items.map((i) => i.id).sort());
      for (const item of items) {
        expect(item).toEqual(json(ref.toListItem(productById.get(item.id)!)));
      }
      const key = sortKey(query);
      const keys = (ids: string[]) => ids.map((id) => JSON.stringify(key(productById.get(id)!)));
      expect(keys(items.map((i) => i.id))).toEqual(keys(expected.items.map((i) => i.id)));
    });
  }

  it('pagination: page, pageSize clamp, page beyond the end', async () => {
    const page2 = parse(
      schema.paginated(schema.productListItem),
      await get('/products', { page: 2, pageSize: 5 }),
    );
    const expected = ref.listProducts({ page: 2, pageSize: 5 });
    expect({ ...page2, items: page2.items.length }).toEqual({ ...expected, items: 5 });
    const clamped = parse(
      schema.paginated(schema.productListItem),
      await get('/products', { pageSize: 500 }),
    );
    expect(clamped.pageSize).toBe(60);
    const beyond = parse(
      schema.paginated(schema.productListItem),
      await get('/products', { page: 99 }),
    );
    expect(beyond).toEqual({ items: [], page: 99, pageSize: 24, total: expected.total });
  });
});

describe('GET /products/facets', () => {
  for (const query of listingQueries()) {
    it(JSON.stringify(query), async () => {
      const body = parse(schema.productFacets, await get('/products/facets', params(query)));
      const expected = json(ref.getProductFacets(query));
      expect(body.total).toBe(expected.total);
      expect(body.price).toEqual(expected.price);
      expect(body.brands).toEqual(expected.brands);
      // Exact including the order of the attribute facets.
      expect(body.attributes).toEqual(expected.attributes);
    });
  }
});

describe('GET /search/suggestions', () => {
  for (const q of ['a', 'do', 'dog', 'royal', 'cat food', 'toy', 'zzzz']) {
    it(q, async () => {
      const body = parse(schema.searchSuggestions, await get('/search/suggestions', { q }));
      const expected = json(ref.getSearchSuggestions(q));
      expect(body.categories).toEqual(expected.categories);
      expect(body.brands.map((b) => b.id).sort()).toEqual(expected.brands.map((b) => b.id).sort());
      // Products: the top 6 by relevance; ties at the cut may differ, so compare the keys.
      const key = sortKey({ search: q, sort: 'relevance' });
      const keys = (ids: string[]) => ids.map((id) => JSON.stringify(key(productById.get(id)!)));
      expect(keys(body.products.map((p) => p.id))).toEqual(
        keys(expected.products.map((p) => p.id)),
      );
    });
  }
});

describe('locations (exact)', () => {
  it('divisions, districts, areas', async () => {
    expect(parse(schema.division.array(), await get('/locations/divisions'))).toEqual(
      json(refClient.listDivisions()),
    );
    for (const d of divisions) {
      expect(
        parse(schema.district.array(), await get('/locations/districts', { divisionId: d.id })),
      ).toEqual(json(refClient.listDistricts(d.id)));
    }
    for (const d of districts) {
      expect(
        parse(schema.area.array(), await get('/locations/areas', { districtId: d.id })),
      ).toEqual(json(refClient.listAreas(d.id)));
    }
  });
});

describe('content (exact)', () => {
  it('banners per placement', async () => {
    for (const placement of ['home_hero', 'home_promo'] as const) {
      expect(parse(schema.banner.array(), await get('/banners', { placement }))).toEqual(
        json(refClient.listBanners(placement)),
      );
    }
  });

  it('active flash sale (products: same items; the API keeps the sale order)', async () => {
    const body = parse(schema.flashSaleDetail, await get('/promotions/flash-sale/active'));
    const expected = json(refClient.getActiveFlashSale());
    expect({ ...body, products: [] }).toEqual({ ...expected, products: [] });
    const sortById = <T extends { id: string }>(list: T[]) =>
      [...list].sort((a, b) => a.id.localeCompare(b.id));
    expect(sortById(body.products)).toEqual(sortById(expected.products));
  });

  it('blog categories, posts (pages, category filter), post detail, related', async () => {
    expect(parse(schema.blogCategory.array(), await get('/blog/categories'))).toEqual(
      json(refBlog.listBlogCategories()),
    );
    for (const category of [undefined, ...blogCategories.map((c) => c.slug), 'nope']) {
      for (const page of [1, 2, 3]) {
        const query = { page, pageSize: 3, ...(category ? { category } : {}) };
        expect(
          parse(schema.paginated(schema.blogPostSummary), await get('/blog/posts', query)),
        ).toEqual(json(refBlog.listBlogPosts(query)));
      }
    }
    expect(await get('/blog/posts')).toEqual(json(refBlog.listBlogPosts({})));
    for (const post of blogPosts) {
      // One deliberate difference: the backend stores article HTML sanitized (the mock serves
      // its sanitizer-test post raw and leaves it to the frontend's render-time sanitizer).
      const ref = json(refBlog.getBlogPost(post.slug)) as { contentHtml: string };
      expect(parse(schema.blogPost, await get(`/blog/posts/${post.slug}`))).toEqual({
        ...ref,
        contentHtml: sanitizeContentHtml(ref.contentHtml, null).html,
      });
      for (const limit of [1, 3, 12]) {
        expect(
          parse(
            schema.blogPostSummary.array(),
            await get(`/blog/posts/${post.slug}/related`, { limit }),
          ),
        ).toEqual(json(refBlog.getRelatedBlogPosts(post.slug, limit)));
      }
    }
    expect(await get('/blog/posts/nope', {}, 404)).toEqual({
      code: 'NOT_FOUND',
      message: 'Post not found',
    });
  });
});

it('seeded data covers what the comparisons need', () => {
  expect(attributes.length).toBeGreaterThan(5);
  expect(activeProducts.length).toBeGreaterThan(30);
});
