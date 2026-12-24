import type { NestExpressApplication } from '@nestjs/platform-express';
import { Redis } from 'ioredis';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { MOCK_ANCHOR } from '../prisma/seed/data/mocks/utils.js';
import { seedDemo } from '../prisma/seed/demo.js';
import { API_PREFIX, createApp } from '../src/bootstrap.js';
import type { Env } from '../src/core/config/env.js';
import type { PrismaClient } from '../src/generated/prisma/client.js';
import { recomputeProductAggregates } from '../src/modules/catalog/product-aggregates.js';
import { createTestPrisma, truncateAll } from './helpers/db.js';
import { TEST_INTERNAL_API_KEY, testEnv } from './helpers/test-env.js';

let prisma: PrismaClient;
let app: NestExpressApplication;
const now = () => new Date(MOCK_ANCHOR);

const api = (path: string) => request(app.getHttpServer()).get(`/${API_PREFIX}${path}`);

async function flushRedis(env: Env) {
  const redis = new Redis(env.REDIS_URL);
  await redis.flushdb();
  await redis.quit();
}

beforeAll(async () => {
  prisma = createTestPrisma();
  await truncateAll(prisma);
  await seedDemo(prisma);
  const env = testEnv({ RATE_LIMIT_GLOBAL_PER_MINUTE: '10000' });
  await flushRedis(env);
  app = await createApp(env, { clock: { now } });
  await app.init();
}, 120_000);

afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});

describe('query validation → 422 VALIDATION_FAILED with field errors', () => {
  const cases: Array<[string, string]> = [
    ['/products?page=abc', 'page'],
    ['/products?page=10001', 'page'],
    ['/products?pageSize=-1', 'pageSize'],
    ['/products?sort=cheapest', 'sort'],
    ['/products?minPrice=1.5', 'minPrice'],
    ['/products?minRating=6', 'minRating'],
    ['/products?inStock=yes', 'inStock'],
    ['/products?ids=not-a-uuid', 'ids.0'],
    [`/products?brand=${Array.from({ length: 101 }, (_, i) => `b${i}`).join(',')}`, 'brand'],
    [
      `/products/facets?attr.lifeStage=${Array.from({ length: 101 }, (_, i) => i).join(',')}`,
      'attr.lifeStage',
    ],
    ['/products?attr.1bad=x', 'attr.1bad'],
    [`/products?${Array.from({ length: 21 }, (_, i) => `attr.a${i}=x`).join('&')}`, 'attr'],
    [`/products?q=${'x'.repeat(201)}`, 'q'],
    ['/products/x/reviews?rating=9', 'rating'],
    ['/banners', 'placement'],
    ['/banners?placement=sidebar', 'placement'],
    ['/locations/districts?divisionId=1', 'divisionId'],
    ['/categories/by-path', 'path'],
    ['/blog/posts?page=0x1', 'page'],
  ];
  for (const [path, field] of cases) {
    it(`${path.slice(0, 70)} → ${field}`, async () => {
      const response = await api(path).expect(422);
      expect(response.body.code).toBe('VALIDATION_FAILED');
      expect(Object.keys(response.body.details.fieldErrors)).toContain(field);
      expect(response.headers['cache-control']).toBe('no-store');
    });
  }

  it('unknown filters are not errors: they match nothing', async () => {
    for (const path of [
      '/products?category=nope',
      '/products?brand=nope',
      '/products?attr.nope=x',
    ]) {
      const response = await api(path).expect(200);
      expect(response.body).toMatchObject({ items: [], total: 0 });
    }
  });

  it('page 0 and a huge pageSize are clamped like the mock', async () => {
    const response = await api('/products?page=0&pageSize=9999').expect(200);
    expect(response.body).toMatchObject({ page: 1, pageSize: 60 });
  });
});

describe('HTTP caching', () => {
  it('public GETs: Cache-Control, weak ETag → 304, never a Set-Cookie', async () => {
    const first = await api('/products?category=dog').expect(200);
    expect(first.headers['cache-control']).toBe('public, max-age=60, stale-while-revalidate=300');
    expect(first.headers['set-cookie']).toBeUndefined();
    const etag = first.headers.etag as string;
    expect(etag).toMatch(/^W\//);
    const again = await api('/products?category=dog').set('If-None-Match', etag).expect(304);
    expect(again.text).toBe('');
  });

  it('suggestions are cached shorter', async () => {
    const response = await api('/search/suggestions?q=dog').expect(200);
    expect(response.headers['cache-control']).toBe(
      'public, max-age=30, stale-while-revalidate=120',
    );
    expect(response.headers['set-cookie']).toBeUndefined();
  });

  it('errors are not cached; /csrf still issues the cookie (no-store)', async () => {
    const missing = await api('/products/no-such-product').expect(404);
    expect(missing.headers['cache-control']).toBe('no-store');
    expect(missing.body).toEqual({ code: 'NOT_FOUND', message: 'Product not found' });
    const csrf = await api('/csrf').expect(200);
    expect(csrf.headers['cache-control']).toBe('no-store');
    expect(String(csrf.headers['set-cookie'])).toContain('ps_csrf=');
  });
});

describe('search', () => {
  it('matches word prefixes ("roy can")', async () => {
    const response = await api('/products?q=roy%20can').expect(200);
    expect(response.body.total).toBeGreaterThan(0);
    for (const item of response.body.items as Array<{
      name: string;
      brand: { name: string } | null;
    }>) {
      expect(`${item.name} ${item.brand?.name ?? ''}`.toLowerCase()).toMatch(/roy/);
    }
  });

  it('falls back to typo matching only when nothing matches exactly', async () => {
    const exact = await api('/products?q=royal').expect(200);
    const typo = await api('/products?q=royl').expect(200);
    expect(typo.body.total).toBeGreaterThan(0);
    const exactIds = new Set((exact.body.items as Array<{ id: string }>).map((i) => i.id));
    for (const item of typo.body.items as Array<{ id: string; name: string }>) {
      expect(item.name.toLowerCase()).toMatch(/roya/);
      expect(exactIds.has(item.id) || item.name.toLowerCase().includes('royal')).toBe(true);
    }
    // Too short for the fallback.
    expect((await api('/products?q=ry').expect(200)).body.total).toBe(0);
    expect((await api('/products?q=qqqqzz').expect(200)).body.total).toBe(0);
  });

  it('finds Bangla text (product name and tag words)', async () => {
    const product = await prisma.product.findFirstOrThrow({
      where: { status: 'active' },
      orderBy: { slug: 'asc' },
    });
    await prisma.product.update({
      where: { id: product.id },
      data: { name: 'রয়েল ক্যানিন অ্যাডাল্ট ডগ ফুড', tags: [...product.tags, 'কুকুর'] },
    });
    await recomputeProductAggregates(prisma, [product.id]);

    for (const q of ['ক্যানিন', 'রয়েল ক্যা', 'কুকুর']) {
      const response = await api(`/products?q=${encodeURIComponent(q)}`).expect(200);
      expect((response.body.items as Array<{ id: string }>).map((i) => i.id)).toContain(product.id);
    }
    const suggestions = await api(`/search/suggestions?q=${encodeURIComponent('ক্যানিন')}`).expect(
      200,
    );
    expect((suggestions.body.products as Array<{ id: string }>)[0]?.id).toBe(product.id);
  });

  it('suggestions: q shorter than 2 characters → empty lists', async () => {
    const response = await api('/search/suggestions?q=d').expect(200);
    expect(response.body).toEqual({ products: [], categories: [], brands: [] });
  });
});

describe('settings, pages, FAQ', () => {
  it('GET /settings/public: allow-listed fields only, zones with `charge`', async () => {
    const response = await api('/settings/public').expect(200);
    const body = response.body as Record<string, Record<string, unknown>>;
    expect(Object.keys(body).sort()).toEqual(['catalog', 'orders', 'returns', 'shipping']);
    expect(body.orders).toEqual({ maxQuantityPerItem: 10, paymentExpiryMinutes: 30 });
    expect(JSON.stringify(body)).not.toContain('maxUnpaidOnlineOrders');
    expect(JSON.stringify(body)).not.toContain('maxPendingCodOrders');
    const zones = body.shipping!.zones as Record<string, Record<string, unknown>>;
    expect(Object.keys(zones.inside_dhaka!).sort()).toEqual(['charge', 'eta', 'label']);
    expect(body.catalog).toMatchObject({ newProductDays: 30, pageSize: 24 });
  });

  it('GET /pages/:slug and /faqs', async () => {
    const page = await api('/pages/shipping-policy').expect(200);
    expect(Object.keys(page.body as object).sort()).toEqual([
      'contentHtml',
      'seo',
      'slug',
      'title',
      'updatedAt',
    ]);
    expect(await api('/pages/nope').expect(404)).toMatchObject({
      body: { code: 'NOT_FOUND', message: 'Page not found' },
    });
    const faqs = (await api('/faqs').expect(200)).body as Array<{
      id: string;
      title: string;
      items: Array<{ id: string; question: string; answer: string }>;
    }>;
    expect(faqs.length).toBeGreaterThan(1);
    expect(faqs[0]!.items.length).toBeGreaterThan(0);
    expect(Object.keys(faqs[0]!.items[0]!).sort()).toEqual(['answer', 'id', 'question']);
  });
});

describe('schedules use the clock', () => {
  it('banners outside their window are hidden', async () => {
    const before = (await api('/banners?placement=home_hero').expect(200)).body as Array<{
      id: string;
    }>;
    const [first] = before;
    await prisma.banner.update({
      where: { id: first!.id },
      data: { startsAt: new Date(MOCK_ANCHOR + 86_400_000) },
    });
    const after = (await api('/banners?placement=home_hero').expect(200)).body as Array<{
      id: string;
    }>;
    expect(after.map((b) => b.id)).not.toContain(first!.id);
    await prisma.banner.update({ where: { id: first!.id }, data: { startsAt: null } });
  });

  it('no running flash sale → 200 with a JSON null body', async () => {
    await prisma.flashSale.updateMany({ data: { endsAt: new Date(MOCK_ANCHOR - 1000) } });
    const response = await api('/promotions/flash-sale/active').expect(200);
    expect(response.headers['content-type']).toMatch(/application\/json/);
    expect(response.text).toBe('null');
  });
});

describe('per-IP rate limits and the internal-key bypass', () => {
  async function appWith(overrides: Record<string, string>) {
    const env = testEnv({ RATE_LIMIT_GLOBAL_PER_MINUTE: '3', ...overrides });
    await flushRedis(env);
    const limited = await createApp(env, { clock: { now } });
    await limited.init();
    return limited;
  }

  async function statuses(target: NestExpressApplication, key?: string, count = 5) {
    const result: number[] = [];
    for (let i = 0; i < count; i++) {
      const req = request(target.getHttpServer()).get(`/${API_PREFIX}/search/suggestions?q=a`);
      result.push((await (key ? req.set('X-Internal-Key', key) : req)).status);
    }
    return result;
  }

  it('limits normal clients; skips them for the right key from a trusted peer', async () => {
    const limited = await appWith({});
    try {
      expect(await statuses(limited)).toEqual([200, 200, 200, 429, 429]);
      await flushRedis(testEnv());
      expect(await statuses(limited, TEST_INTERNAL_API_KEY)).toEqual([200, 200, 200, 200, 200]);
      await flushRedis(testEnv());
      expect(await statuses(limited, `${TEST_INTERNAL_API_KEY}x`)).toEqual([
        200, 200, 200, 429, 429,
      ]);
    } finally {
      await limited.close();
    }
  });

  it('the right key from an untrusted peer does NOT bypass', async () => {
    // Loopback (supertest) is not in TRUST_PROXY here.
    const limited = await appWith({ TRUST_PROXY: '10.9.9.9' });
    try {
      expect(await statuses(limited, TEST_INTERNAL_API_KEY)).toEqual([200, 200, 200, 429, 429]);
    } finally {
      await limited.close();
    }
  });

  it('/search/suggestions has its own 120/min cap', async () => {
    const limited = await appWith({ RATE_LIMIT_GLOBAL_PER_MINUTE: '10000' });
    try {
      const result = await statuses(limited, undefined, 121);
      expect(result.slice(0, 120).every((s) => s === 200)).toBe(true);
      expect(result[120]).toBe(429);
    } finally {
      await limited.close();
    }
  });
});
