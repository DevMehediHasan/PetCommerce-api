import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { Logger } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Redis } from 'ioredis';
import sharp from 'sharp';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { seedDemo } from '../prisma/seed/demo.js';
import { createApp } from '../src/bootstrap.js';
import type { Env } from '../src/core/config/env.js';
import { PrismaService } from '../src/core/prisma/prisma.service.js';
import { JobHeartbeat } from '../src/core/queue/job-heartbeat.js';
import { QueueService } from '../src/core/queue/queue.service.js';
import { StorageService } from '../src/core/storage/storage.service.js';
import type { PrismaClient } from '../src/generated/prisma/client.js';
import { SlugsService } from '../src/modules/catalog/slugs.service.js';
import { MediaSweepService } from '../src/modules/media/media-sweep.service.js';
import { MediaService } from '../src/modules/media/media.service.js';
import { enqueueRevalidation } from '../src/modules/revalidation/revalidation-outbox.js';
import {
  type PostResult,
  RevalidationService,
} from '../src/modules/revalidation/revalidation.service.js';
import { loggedInAdmin } from './helpers/admin.js';
import type { Browser } from './helpers/customer.js';
import { createTestPrisma, truncateAll } from './helpers/db.js';
import { testEnv } from './helpers/test-env.js';

const START = Date.parse('2026-12-25T06:00:00.000Z');
let nowMs = START;
const clock = { now: () => new Date(nowMs) };
const stepClock = () => {
  nowMs += 30_000;
  return new Date(nowMs);
};
const SECRET = 'revalidate-secret-for-tests-0123456789';
const HOUR = 3600_000;
const DAY = 24 * HOUR;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/* ─── A fake frontend /api/revalidate ──────────────────────────────────────── */

interface StubCall {
  tags: string[];
  secret: string | undefined;
}
const calls: StubCall[] = [];
let respond: (call: StubCall) => Promise<number> = () => Promise.resolve(200);
let stub: Server;

function startStub(): Promise<string> {
  stub = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => {
      const call = {
        tags: (JSON.parse(body) as { tags: string[] }).tags,
        secret: req.headers['x-revalidate-secret'] as string | undefined,
      };
      calls.push(call);
      void respond(call).then((status) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ revalidated: status === 200 }));
      });
    });
  });
  return new Promise((resolve) =>
    stub.listen(0, '127.0.0.1', () =>
      resolve(`http://127.0.0.1:${(stub.address() as AddressInfo).port}/api/revalidate`),
    ),
  );
}

let prisma: PrismaClient;
let app: NestExpressApplication;
let redis: Redis;
let env: Env;
let revalidation: RevalidationService;

beforeAll(async () => {
  const url = await startStub();
  env = testEnv({
    RATE_LIMIT_GLOBAL_PER_MINUTE: '100000',
    REVALIDATE_URL: url,
    REVALIDATE_SECRET: SECRET,
  });
  prisma = createTestPrisma();
  await truncateAll(prisma);
  await seedDemo(prisma);
  redis = new Redis(env.REDIS_URL);
  app = await createApp(env, { clock });
  await app.init();
  revalidation = app.get(RevalidationService);
}, 120_000);

beforeEach(async () => {
  await redis.flushdb();
  nowMs = START;
  calls.length = 0;
  respond = () => Promise.resolve(200);
  await prisma.revalidationOutbox.deleteMany();
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await app?.close();
  await redis?.quit();
  await prisma?.$disconnect();
  await new Promise((resolve) => stub?.close(resolve));
});

const admin = (role: 'admin' | 'manager' | 'editor' | 'order_handler' = 'editor') =>
  loggedInAdmin(app, prisma, role, stepClock);
const outbox = () => prisma.revalidationOutbox.findMany({ orderBy: { id: 'asc' } });
const outboxTags = async () => new Set((await outbox()).flatMap((row) => row.tags));
const category = (path: string) => prisma.category.findUniqueOrThrow({ where: { path } });
const errorOf = (res: { status: number; body?: { code?: string } }) => ({
  status: res.status,
  code: res.body?.code,
});
const auditCount = (entityId: string) => prisma.auditLog.count({ where: { entityId } });
const resolve = (b: Browser, type: string, slug: string) =>
  b.get(`/slug-redirects/resolve?type=${type}&slug=${encodeURIComponent(slug)}`);

let seq = 0;
/** A product straight in the DB (the product API is B5a-3). */
async function makeProduct(options: {
  categoryId: string;
  status?: 'active' | 'draft';
  tags?: string[];
  name?: string;
  brandId?: string;
}) {
  const n = ++seq;
  const status = options.status ?? 'active';
  return prisma.product.create({
    data: {
      slug: `zz-product-${n}-${randomUUID().slice(0, 8)}`,
      name: options.name ?? `Test product ${n}`,
      shortDescription: 'x',
      description: 'x',
      categoryId: options.categoryId,
      brandId: options.brandId ?? null,
      tags: options.tags ?? [],
      status,
      publishedAt: status === 'active' ? new Date(START) : null,
    },
  });
}

const searchable = async (productId: string, word: string) => {
  const rows = await prisma.$queryRaw<Array<{ hit: boolean }>>`
    SELECT coalesce(search_vector @@ to_tsquery('simple', ${word}), false) AS hit FROM products
    WHERE id = ${productId}::uuid`;
  return rows[0]!.hit;
};

/* ─── Revalidation outbox ─────────────────────────────────────────────────── */

describe('revalidation outbox', () => {
  it('a committed change writes one outbox row (tags + audit in the same transaction); a stale one writes nothing', async () => {
    const { b } = await admin('editor');
    const brand = await prisma.brand.findUniqueOrThrow({ where: { slug: 'royal-canin' } });
    const before = await auditCount(brand.id);

    const stale = await b.patch(`/admin/brands/${brand.id}`, {
      version: brand.version + 1,
      name: 'Royal Canin X',
    });
    expect(errorOf(stale)).toEqual({ status: 409, code: 'VERSION_CONFLICT' });
    expect(stale.body.details).toEqual({ currentVersion: brand.version });
    expect(await outbox()).toEqual([]);
    expect(await auditCount(brand.id)).toBe(before);

    const ok = await b
      .patch(`/admin/brands/${brand.id}`, { version: brand.version, name: 'Royal Canin X' })
      .expect(200);
    expect(ok.body).toMatchObject({ name: 'Royal Canin X', version: brand.version + 1 });
    const rows = await outbox();
    expect(rows).toHaveLength(1);
    const products = await prisma.product.findMany({
      where: { brandId: brand.id, status: 'active', deletedAt: null },
    });
    expect(rows[0]!.tags).toEqual(
      expect.arrayContaining(['brands', 'products', ...products.map((p) => `product:${p.slug}`)]),
    );
    expect(await auditCount(brand.id)).toBe(before + 1);
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { entityId: brand.id, action: 'brand.updated' },
    });
    expect(audit.before).toMatchObject({ name: 'Royal Canin', version: brand.version });
    expect(audit.after).toMatchObject({ name: 'Royal Canin X', version: brand.version + 1 });
  });

  it('dispatch: batches of 64 tags with the secret header; rows deleted after 2xx', async () => {
    const tags = Array.from({ length: 100 }, (_, i) => `product:batch-${i}`);
    await prisma.$transaction((tx) => enqueueRevalidation(tx, tags));
    const result = await revalidation.dispatch();
    expect(result).toEqual({ sent: 1, posts: 2, failed: 0 });
    expect(calls.map((c) => c.tags.length)).toEqual([64, 36]);
    expect(calls.every((c) => c.secret === SECRET)).toBe(true);
    expect(new Set(calls.flatMap((c) => c.tags))).toEqual(new Set(tags));
    expect(await outbox()).toEqual([]);
  });

  it('frontend 500: the admin save is 200 anyway; retried with backoff until it works', async () => {
    respond = () => Promise.resolve(500);
    const { b } = await admin('editor');
    const brand = await prisma.brand.findUniqueOrThrow({ where: { slug: 'pedigree' } });
    await b
      .patch(`/admin/brands/${brand.id}`, { version: brand.version, isFeatured: true })
      .expect(200);

    expect((await revalidation.dispatch()).failed).toBe(1);
    let [row] = await outbox();
    expect(row).toMatchObject({ attempts: 1, claimToken: null, lastError: 'HTTP 500' });
    expect(row!.nextAttemptAt.getTime()).toBe(nowMs + 5_000);
    // Not due yet: nothing sent.
    await revalidation.dispatch();
    expect(calls).toHaveLength(1);

    nowMs += 6_000;
    respond = () => Promise.resolve(500);
    await revalidation.dispatch();
    [row] = await outbox();
    expect(row).toMatchObject({ attempts: 2 });
    expect(row!.nextAttemptAt.getTime()).toBe(nowMs + 10_000);

    nowMs += 11_000;
    respond = () => Promise.resolve(200);
    expect(await revalidation.dispatch()).toMatchObject({ sent: 1, failed: 0 });
    expect(await outbox()).toEqual([]);
    expect(calls).toHaveLength(3);
  });

  it('frontend down for hours: rows are never dropped (no attempt limit, backoff capped at 5 min); the first success pulls the rest forward', async () => {
    respond = () => Promise.resolve(503);
    await prisma.$transaction((tx) => enqueueRevalidation(tx, ['product:down-1']));
    await prisma.$transaction((tx) => enqueueRevalidation(tx, ['product:down-2']));
    // Two hours of failures, a dispatch whenever something is due.
    const end = nowMs + 2 * HOUR;
    let rounds = 0;
    while (nowMs < end) {
      await revalidation.dispatch();
      rounds++;
      nowMs += 60_000;
    }
    const rows = await outbox();
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.deadAt === null && r.attempts > 8)).toBe(true);
    // Backoff never beyond 5 minutes.
    expect(Math.max(...rows.map((r) => r.nextAttemptAt.getTime() - nowMs))).toBeLessThanOrEqual(
      5 * 60_000,
    );
    expect(rounds).toBe(120);
    const ready = await request(app.getHttpServer()).get('/health/ready').expect(200);
    expect(ready.body.revalidation).toEqual({ pending: 2, retrying: 2, dead: 0 });

    // The frontend is back: a new change goes out at once and the waiting rows follow in the
    // same dispatch (not after their backoff).
    respond = () => Promise.resolve(200);
    await prisma.$transaction((tx) => enqueueRevalidation(tx, ['product:back']));
    await prisma.revalidationOutbox.updateMany({
      where: { tags: { has: 'product:back' } },
      data: { nextAttemptAt: new Date(nowMs) },
    });
    await revalidation.dispatch();
    expect(await outbox()).toEqual([]);
    expect(new Set(calls.slice(-3).flatMap((c) => c.tags))).toEqual(
      new Set(['product:back', 'product:down-1', 'product:down-2']),
    );
  });

  it('dead rows (bad config): GET /admin/revalidate shows them; POST /admin/revalidate/dead/requeue sends them again', async () => {
    respond = () => Promise.resolve(401);
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    await prisma.$transaction((tx) => enqueueRevalidation(tx, ['product:dead']));
    await revalidation.dispatch();
    expect((await outbox())[0]!.deadAt).not.toBeNull();

    const handler = await admin('order_handler');
    expect(errorOf(await handler.b.get('/admin/revalidate'))).toEqual({
      status: 403,
      code: 'FORBIDDEN',
    });
    expect(errorOf(await handler.b.post('/admin/revalidate/dead/requeue'))).toEqual({
      status: 403,
      code: 'FORBIDDEN',
    });

    const { b, id } = await admin('manager');
    const status = (await b.get('/admin/revalidate').expect(200)).body as {
      enabled: boolean;
      dead: number;
      failing: Array<{ lastError: string | null; dead: boolean; tagCount: number }>;
    };
    expect(status).toMatchObject({ enabled: true, pending: 0, retrying: 0, dead: 1 });
    expect(status.failing[0]).toMatchObject({ lastError: 'HTTP 401', dead: true, tagCount: 1 });

    // The secret is fixed; the admin requeues.
    respond = () => Promise.resolve(200);
    const res = await b.post('/admin/revalidate/dead/requeue').expect(200);
    expect(res.body).toEqual({ requeued: 1 });
    expect((await outbox())[0]).toMatchObject({ deadAt: null, attempts: 0, lastError: null });
    expect(
      await prisma.auditLog.count({ where: { adminUserId: id, action: 'cache.dead_requeued' } }),
    ).toBe(1);
    await revalidation.dispatch();
    expect(await outbox()).toEqual([]);
    expect(calls.at(-1)!.tags).toEqual(['product:dead']);
    expect((await b.post('/admin/revalidate/dead/requeue').expect(200)).body).toEqual({
      requeued: 0,
    });
  });

  it('a new row is due at once even when the database clock is ahead of the app clock', async () => {
    await prisma.$transaction((tx) => enqueueRevalidation(tx, ['product:skew']));
    // The DB stamped it 1 h "later" than this process thinks it is.
    await prisma.revalidationOutbox.updateMany({
      data: { nextAttemptAt: new Date(nowMs + HOUR) },
    });
    expect(await revalidation.dispatch()).toMatchObject({ sent: 1, failed: 0 });
    expect(calls.map((c) => c.tags)).toEqual([['product:skew']]);
    expect(await outbox()).toEqual([]);
  });

  it('401 / 404 (wrong or missing secret): not retried, kept as dead, logged without the secret', async () => {
    const errors = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    for (const status of [401, 404]) {
      await prisma.revalidationOutbox.deleteMany();
      respond = () => Promise.resolve(status);
      await prisma.$transaction((tx) => enqueueRevalidation(tx, ['products']));
      await revalidation.dispatch();
      const [row] = await outbox();
      expect(row).toMatchObject({ attempts: 1, lastError: `HTTP ${status}` });
      expect(row!.deadAt).not.toBeNull();
      nowMs += HOUR;
      const sent = calls.length;
      await revalidation.dispatch();
      expect(calls.length).toBe(sent);
    }
    const logged = errors.mock.calls.map((c) => String(c[0])).join('\n');
    expect(logged).toMatch(/refused \(HTTP 401\)/);
    expect(logged).not.toContain(SECRET);
    const rows = await prisma.$queryRaw<Array<{ t: string }>>`
      SELECT row_to_json(o)::text AS t FROM revalidation_outbox o`;
    expect(rows.every((r) => !r.t.includes(SECRET))).toBe(true);
    const ready = await request(app.getHttpServer()).get('/health/ready').expect(200);
    expect(ready.body.revalidation).toEqual({ pending: 0, retrying: 0, dead: 1 });
  });

  it('a change committed while a POST is running goes out in a later POST (never dropped)', async () => {
    await prisma.$transaction((tx) => enqueueRevalidation(tx, ['product:first']));
    const post = async (tags: string[]): Promise<PostResult> => {
      if (calls.length === 0) {
        // The POST has started; a new change commits now.
        await prisma.$transaction((tx) =>
          enqueueRevalidation(tx, ['product:first', 'product:new']),
        );
      }
      return revalidation.post(tags);
    };
    await revalidation.dispatch(post);
    expect(calls[0]!.tags).toEqual(['product:first']);
    expect(calls.slice(1).some((c) => c.tags.includes('product:new'))).toBe(true);
    expect(await outbox()).toEqual([]);
  });

  it('a dispatcher that crashed after claiming: the rows are sent again after the lease', async () => {
    await prisma.$transaction((tx) => enqueueRevalidation(tx, ['product:crash']));
    await expect(
      revalidation.dispatch(() => Promise.reject(new Error('process killed'))),
    ).rejects.toThrow('process killed');
    const [claimed] = await outbox();
    expect(claimed!.claimToken).not.toBeNull();

    await revalidation.dispatch();
    expect(calls).toHaveLength(0); // the lease still holds
    nowMs += 61_000;
    await revalidation.dispatch();
    expect(calls.map((c) => c.tags)).toEqual([['product:crash']]);
    expect(await outbox()).toEqual([]);
  });

  it('two dispatchers at once: every row sent exactly once, none left behind', async () => {
    const tags = Array.from({ length: 300 }, (_, i) => `product:pair-${i}`);
    for (const tag of tags) await prisma.$transaction((tx) => enqueueRevalidation(tx, [tag]));
    const seen: string[] = [];
    const post = async (batch: string[]): Promise<PostResult> => {
      await sleep(20);
      seen.push(...batch);
      return { ok: true };
    };
    const [a, c] = await Promise.all([revalidation.dispatch(post), revalidation.dispatch(post)]);
    expect(a.sent + c.sent).toBe(300);
    expect(seen.sort()).toEqual([...tags].sort());
    expect(await outbox()).toEqual([]);
  });

  it('REVALIDATE_URL unset (development): a startup warning, saves work, rows discarded unsent', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const off = new RevalidationService(
      app.get(PrismaService),
      app.get(QueueService),
      app.get(JobHeartbeat),
      clock,
      { ...env, REVALIDATE_URL: undefined, REVALIDATE_SECRET: undefined },
    );
    await off.onModuleInit();
    expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(
      /REVALIDATE_URL is not set: storefront cache revalidation is OFF/,
    );
    await prisma.$transaction((tx) => enqueueRevalidation(tx, ['products']));
    expect(await off.dispatch()).toMatchObject({ sent: 1, posts: 0 });
    expect(calls).toHaveLength(0);
    expect(await outbox()).toEqual([]);
  });

  it('manual POST /admin/revalidate: permission, tag validation, audit', async () => {
    const handler = await admin('order_handler');
    expect(errorOf(await handler.b.post('/admin/revalidate', {}))).toEqual({
      status: 403,
      code: 'FORBIDDEN',
    });
    const { b, id } = await admin('manager');
    const bad = await b.post('/admin/revalidate', { tags: ['Not A Tag'] });
    expect(errorOf(bad)).toEqual({ status: 422, code: 'VALIDATION_FAILED' });
    const res = await b.post('/admin/revalidate', { tags: ['product:x', 'products'] }).expect(202);
    expect(res.body).toEqual({ queued: ['product:x', 'products'] });
    expect(await outboxTags()).toEqual(new Set(['product:x', 'products']));
    expect(
      await prisma.auditLog.count({
        where: { adminUserId: id, action: 'cache.revalidate_requested' },
      }),
    ).toBe(1);
  });
});

/* ─── Slugs and redirects ─────────────────────────────────────────────────── */

describe('slugs and redirects', () => {
  it('brand slug A → B → A: old slug redirects, own old slug taken back, nobody else gets it', async () => {
    const { b } = await admin('editor');
    const created = await b.post('/admin/brands', { name: 'Acme One' }).expect(201);
    const id = created.body.id as string;
    expect(created.body).toMatchObject({ slug: 'acme-one', version: 1 });

    await b.patch(`/admin/brands/${id}`, { version: 1, slug: 'acme-two' }).expect(200);
    expect((await resolve(b, 'brand', 'acme-one').expect(200)).body).toEqual({
      type: 'brand',
      slug: 'acme-two',
    });
    const thief = await b.post('/admin/brands', { name: 'Thief', slug: 'acme-one' });
    expect(errorOf(thief)).toEqual({ status: 409, code: 'SLUG_TAKEN' });

    await b.patch(`/admin/brands/${id}`, { version: 2, slug: 'acme-one' }).expect(200);
    const redirects = await prisma.slugRedirect.findMany({
      where: { entityType: 'brand', targetId: id },
    });
    expect(redirects.map((r) => r.oldSlug)).toEqual(['acme-two']);
    expect((await resolve(b, 'brand', 'acme-two').expect(200)).body.slug).toBe('acme-one');
    expect((await resolve(b, 'brand', 'acme-one').expect(200)).body.slug).toBe('acme-one');
  });

  it('two brands race for one slug: exactly one is created', async () => {
    const { b } = await admin('editor');
    const results = await Promise.all([
      b.post('/admin/brands', { name: 'Race One', slug: 'race-brand' }),
      b.post('/admin/brands', { name: 'Race Two', slug: 'race-brand' }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(results.find((r) => r.status === 409)!.body.code).toBe('SLUG_TAKEN');
    expect(await prisma.brand.count({ where: { slug: 'race-brand' } })).toBe(1);
  });

  it('draft never published: slug change leaves no redirect; published product: redirect', async () => {
    const slugs = app.get(SlugsService);
    const db = app.get(PrismaService);
    const { id: categoryId } = await category('dog/dog-toys');
    const draft = await makeProduct({ categoryId, status: 'draft' });
    const live = await makeProduct({ categoryId, status: 'active' });
    for (const product of [draft, live]) {
      const newSlug = `${product.slug}-renamed`;
      const result = await db.$transaction(async (tx) => {
        await slugs.lock(tx, 'product');
        const changed = await slugs.changeSlug(tx, 'product', {
          id: product.id,
          oldSlug: product.slug,
          newSlug,
          wasPublic: product.publishedAt !== null,
        });
        await tx.product.update({ where: { id: product.id }, data: { slug: newSlug } });
        return changed;
      });
      expect(result.redirected).toBe(product === live);
    }
    expect(await prisma.slugRedirect.count({ where: { targetId: draft.id } })).toBe(0);
    expect(await prisma.slugRedirect.count({ where: { targetId: live.id } })).toBe(1);
    const b = (await admin()).b;
    expect((await resolve(b, 'product', live.slug).expect(200)).body).toEqual({
      type: 'product',
      slug: `${live.slug}-renamed`,
    });
    expect((await resolve(b, 'product', draft.slug)).status).toBe(404);
  });

  it('an old category path is reserved; the owner may take it back; a live path wins over a redirect', async () => {
    const { b } = await admin('editor');
    const dog = await category('dog');
    const x = (
      await b.post('/admin/categories', { name: 'ZZ Alpha', parentId: dog.id }).expect(201)
    ).body;
    expect(x.path).toBe('dog/zz-alpha');
    await b.patch(`/admin/categories/${x.id}`, { version: x.version, slug: 'zz-beta' }).expect(200);
    expect((await resolve(b, 'category', 'dog/zz-alpha').expect(200)).body).toEqual({
      type: 'category',
      slug: 'zz-beta',
      path: 'dog/zz-beta',
    });

    // Another category whose path would be the old path: refused (the redirect keeps working).
    const other = await b.post('/admin/categories', {
      name: 'Other',
      slug: 'zz-alpha',
      parentId: dog.id,
    });
    expect(errorOf(other)).toEqual({ status: 409, code: 'SLUG_TAKEN' });
    expect(other.body.details).toEqual({ path: 'dog/zz-alpha' });
    // The same slug elsewhere is fine: only the path is reserved.
    const cat = await category('cat');
    await b
      .post('/admin/categories', { name: 'Other', slug: 'zz-alpha', parentId: cat.id })
      .expect(201);

    // The owner takes its old path back (slug zz-gamma, under dog, renamed path cycle).
    const xNow = await prisma.category.findUniqueOrThrow({ where: { id: x.id } });
    await b
      .patch(`/admin/categories/${x.id}`, { version: xNow.version, slug: 'zz-gamma' })
      .expect(200);
    expect(
      (
        await prisma.slugRedirect.findMany({
          where: { entityType: 'category', targetId: x.id },
          orderBy: { oldSlug: 'asc' },
        })
      ).map((r) => r.oldSlug),
    ).toEqual(['dog/zz-alpha', 'dog/zz-beta']);
    const back = await prisma.category.findUniqueOrThrow({ where: { id: x.id } });
    await b
      .patch(`/admin/categories/${x.id}`, { version: back.version, slug: 'zz-beta' })
      .expect(200);
    expect(
      (
        await prisma.slugRedirect.findMany({
          where: { entityType: 'category', targetId: x.id },
          orderBy: { oldSlug: 'asc' },
        })
      ).map((r) => r.oldSlug),
    ).toEqual(['dog/zz-alpha', 'dog/zz-gamma']);
    expect((await resolve(b, 'category', 'dog/zz-beta').expect(200)).body.path).toBe('dog/zz-beta');

    // Legacy data: a redirect row with the same key as a live path → the live category wins.
    const food = await category('dog/dog-food');
    await prisma.slugRedirect.create({
      data: { entityType: 'category', oldSlug: 'dog/dog-toys', targetId: food.id },
    });
    expect((await resolve(b, 'category', 'dog/dog-toys').expect(200)).body.path).toBe(
      'dog/dog-toys',
    );
  });

  it('GET /slug-redirects/resolve: unknown → 404, bad input → 422, deleted target → 404', async () => {
    const { b } = await admin('editor');
    expect((await resolve(b, 'product', 'no-such-thing')).status).toBe(404);
    expect(errorOf(await b.get('/slug-redirects/resolve?type=user&slug=x'))).toEqual({
      status: 422,
      code: 'VALIDATION_FAILED',
    });
    expect(errorOf(await b.get('/slug-redirects/resolve?type=brand'))).toEqual({
      status: 422,
      code: 'VALIDATION_FAILED',
    });
    const created = (await b.post('/admin/brands', { name: 'Gone Brand' }).expect(201)).body;
    await b.patch(`/admin/brands/${created.id}`, { version: 1, slug: 'gone-brand-2' }).expect(200);
    await b.del(`/admin/brands/${created.id}?version=2`).expect(204);
    expect((await resolve(b, 'brand', 'gone-brand')).status).toBe(404);
  });
});

/* ─── Categories ──────────────────────────────────────────────────────────── */

describe('categories', () => {
  it('move: subtree paths, redirects, search_vector and tags change in one transaction', async () => {
    const { b, id: adminId } = await admin('editor');
    const p = (await b.post('/admin/categories', { name: 'ZZ Parent' }).expect(201)).body;
    const c = (await b.post('/admin/categories', { name: 'ZZ Child', parentId: p.id }).expect(201))
      .body;
    const g = (await b.post('/admin/categories', { name: 'ZZ Grand', parentId: c.id }).expect(201))
      .body;
    const target = (await b.post('/admin/categories', { name: 'Quokka Section' }).expect(201)).body;
    const product = await makeProduct({ categoryId: g.id, name: 'Zebra kibble' });
    expect(await searchable(product.id, 'quokka')).toBe(false);
    await prisma.revalidationOutbox.deleteMany();

    const moved = await b
      .patch(`/admin/categories/${p.id}`, { version: p.version, parentId: target.id })
      .expect(200);
    expect(moved.body.stats).toEqual({
      subtreeCategories: 3,
      redirectsWritten: 3,
      productsRecomputed: 1,
      tagsQueued: expect.any(Number),
    });
    const paths = await prisma.category.findMany({
      where: { id: { in: [p.id, c.id, g.id] } },
      orderBy: { path: 'asc' },
    });
    expect(paths.map((x) => x.path)).toEqual([
      'quokka-section/zz-parent',
      'quokka-section/zz-parent/zz-child',
      'quokka-section/zz-parent/zz-child/zz-grand',
    ]);
    const redirects = await prisma.slugRedirect.findMany({
      where: { entityType: 'category', targetId: { in: [p.id, c.id, g.id] } },
      orderBy: { oldSlug: 'asc' },
    });
    expect(redirects.map((r) => [r.oldSlug, r.targetId])).toEqual([
      ['zz-parent', p.id],
      ['zz-parent/zz-child', c.id],
      ['zz-parent/zz-child/zz-grand', g.id],
    ]);
    expect(await searchable(product.id, 'quokka')).toBe(true);
    const tags = await outboxTags();
    for (const tag of [
      'categories',
      'products',
      `product:${product.slug}`,
      'category:zz-parent',
      'category:zz-parent/zz-child/zz-grand',
      'category:quokka-section/zz-parent',
      'category:quokka-section/zz-parent/zz-child/zz-grand',
      'category:quokka-section',
    ]) {
      expect(tags).toContain(tag);
    }
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { entityId: p.id, action: 'category.updated' },
    });
    expect(audit.adminUserId).toBe(adminId);
    expect(audit.before).toMatchObject({ parentId: null, path: 'zz-parent' });
    expect(audit.after).toMatchObject({
      parentId: target.id,
      path: 'quokka-section/zz-parent',
      movedSubtree: { subtreeCategories: 3 },
    });
    // Public API follows: the old path 404s, resolve points to the new one.
    expect((await b.get('/categories/by-path?path=zz-parent')).status).toBe(404);
    expect((await resolve(b, 'category', 'zz-parent/zz-child').expect(200)).body.path).toBe(
      'quokka-section/zz-parent/zz-child',
    );
  });

  it('crossing moves at the same time: one succeeds, the other is CATEGORY_CYCLE', async () => {
    const { b } = await admin('editor');
    const a = (await b.post('/admin/categories', { name: 'ZZ Cross A' }).expect(201)).body;
    const c = (await b.post('/admin/categories', { name: 'ZZ Cross B' }).expect(201)).body;
    const results = await Promise.all([
      b.patch(`/admin/categories/${a.id}`, { version: a.version, parentId: c.id }),
      b.patch(`/admin/categories/${c.id}`, { version: c.version, parentId: a.id }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 422]);
    expect(results.find((r) => r.status === 422)!.body.code).toBe('CATEGORY_CYCLE');
    const rows = await prisma.category.findMany({ where: { id: { in: [a.id, c.id] } } });
    // Exactly one is under the other; no cycle.
    expect(rows.filter((r) => r.parentId !== null)).toHaveLength(1);
  });

  it('under itself or its own descendant → 422 CATEGORY_CYCLE, nothing written', async () => {
    const { b } = await admin('editor');
    const dog = await category('dog');
    const food = await category('dog/dog-food');
    for (const parentId of [dog.id, food.id]) {
      const res = await b.patch(`/admin/categories/${dog.id}`, { version: dog.version, parentId });
      expect(errorOf(res)).toEqual({ status: 422, code: 'CATEGORY_CYCLE' });
    }
    expect(await category('dog')).toMatchObject({ version: dog.version, parentId: null });
    expect(await outbox()).toEqual([]);
  });

  it('stale version → 409 VERSION_CONFLICT: no change, no audit row, no outbox row', async () => {
    const { b } = await admin('editor');
    const toys = await category('dog/dog-toys');
    const audits = await auditCount(toys.id);
    await b.patch(`/admin/categories/${toys.id}`, { version: toys.version, name: 'Dog Toys!' });
    await prisma.revalidationOutbox.deleteMany();
    const res = await b.patch(`/admin/categories/${toys.id}`, {
      version: toys.version,
      name: 'Lost update',
    });
    expect(errorOf(res)).toEqual({ status: 409, code: 'VERSION_CONFLICT' });
    expect((await category('dog/dog-toys')).name).toBe('Dog Toys!');
    expect(await auditCount(toys.id)).toBe(audits + 1);
    expect(await outbox()).toEqual([]);
  });

  it('delete: children → 409, products → 409, empty → soft delete (slug stays reserved)', async () => {
    const { b } = await admin('editor');
    const dog = await category('dog');
    expect(errorOf(await b.del(`/admin/categories/${dog.id}?version=${dog.version}`))).toEqual({
      status: 409,
      code: 'CATEGORY_HAS_CHILDREN',
    });
    const dry = await category('dog/dog-food/dog-dry-food');
    expect(errorOf(await b.del(`/admin/categories/${dry.id}?version=${dry.version}`))).toEqual({
      status: 409,
      code: 'CATEGORY_HAS_PRODUCTS',
    });
    const empty = (await b.post('/admin/categories', { name: 'ZZ Empty' }).expect(201)).body;
    expect(errorOf(await b.del(`/admin/categories/${empty.id}?version=9`))).toEqual({
      status: 409,
      code: 'VERSION_CONFLICT',
    });
    await b.del(`/admin/categories/${empty.id}?version=${empty.version}`).expect(204);
    expect(
      (await prisma.category.findUniqueOrThrow({ where: { id: empty.id } })).deletedAt,
    ).not.toBeNull();
    expect((await b.get(`/admin/categories/${empty.id}`)).status).toBe(404);
    expect(errorOf(await b.post('/admin/categories', { name: 'Again', slug: 'zz-empty' }))).toEqual(
      { status: 409, code: 'SLUG_TAKEN' },
    );
  });

  it('permissions: an order handler may read categories but not change them or tags', async () => {
    const handler = await admin('order_handler');
    expect((await handler.b.get('/admin/categories')).status).toBe(200); // products.read
    expect(errorOf(await handler.b.post('/admin/categories', { name: 'Nope' }))).toEqual({
      status: 403,
      code: 'FORBIDDEN',
    });
    expect(errorOf(await handler.b.post('/admin/tags/rename', { from: 'new', to: 'x' }))).toEqual({
      status: 403,
      code: 'FORBIDDEN',
    });
  });
});

/* ─── Brands ──────────────────────────────────────────────────────────────── */

describe('brands', () => {
  it('rename recomputes its products’ search text; in use → 409 BRAND_IN_USE; empty → soft delete', async () => {
    const { b } = await admin('editor');
    const pawco = await prisma.brand.findUniqueOrThrow({ where: { slug: 'pawco' } });
    const product = await prisma.product.findFirstOrThrow({ where: { brandId: pawco.id } });
    expect(await searchable(product.id, 'zenith')).toBe(false);
    await b
      .patch(`/admin/brands/${pawco.id}`, { version: pawco.version, name: 'PawCo Zenith' })
      .expect(200);
    expect(await searchable(product.id, 'zenith')).toBe(true);

    const del = await b.del(`/admin/brands/${pawco.id}?version=${pawco.version + 1}`);
    expect(errorOf(del)).toEqual({ status: 409, code: 'BRAND_IN_USE' });
    expect(del.body.details.products).toBeGreaterThan(0);

    const list = (await b.get('/admin/brands').expect(200)).body as Array<{ slug: string }>;
    expect(list.some((x) => x.slug === 'pawco')).toBe(true);
  });
});

/* ─── Tags ────────────────────────────────────────────────────────────────── */

describe('tags', () => {
  it('list with counts; rename; merge keeps order without duplicates; delete; version bumped', async () => {
    const { b } = await admin('editor');
    const { id: categoryId } = await category('dog/dog-toys');
    const one = await makeProduct({ categoryId, tags: ['zz-a', 'zz-b', 'zz-c'] });
    const two = await makeProduct({ categoryId, tags: ['zz-b'] });

    const listed = (await b.get('/admin/tags?q=zz-').expect(200)).body;
    expect(listed).toEqual([
      { tag: 'zz-b', count: 2 },
      { tag: 'zz-a', count: 1 },
      { tag: 'zz-c', count: 1 },
    ]);

    expect(
      (await b.post('/admin/tags/rename', { from: 'zz-a', to: 'zz-x' }).expect(200)).body,
    ).toEqual({ products: 1, merged: false });
    expect((await prisma.product.findUniqueOrThrow({ where: { id: one.id } })).tags).toEqual([
      'zz-x',
      'zz-b',
      'zz-c',
    ]);
    expect(
      (await b.post('/admin/tags/rename', { from: 'zz-x', to: 'zz-b' }).expect(200)).body,
    ).toEqual({ products: 1, merged: true });
    expect((await prisma.product.findUniqueOrThrow({ where: { id: one.id } })).tags).toEqual([
      'zz-b',
      'zz-c',
    ]);
    expect((await b.del('/admin/tags/zz-c').expect(200)).body).toEqual({ products: 1 });
    const after = await prisma.product.findMany({ where: { id: { in: [one.id, two.id] } } });
    expect(after.map((p) => p.tags)).toEqual([['zz-b'], ['zz-b']]);
    expect(after.find((p) => p.id === one.id)!.version).toBe(one.version + 3);
    expect(await outboxTags()).toContain(`product:${one.slug}`);
    expect(
      await prisma.auditLog.count({
        where: { entityType: 'tag', action: { in: ['tag.renamed', 'tag.deleted'] } },
      }),
    ).toBeGreaterThanOrEqual(3);

    expect(errorOf(await b.post('/admin/tags/rename', { from: 'zz-none', to: 'zz-y' }))).toEqual({
      status: 404,
      code: 'NOT_FOUND',
    });
    expect(errorOf(await b.post('/admin/tags/rename', { from: 'zz-b', to: 'Bad Tag' }))).toEqual({
      status: 422,
      code: 'VALIDATION_FAILED',
    });
  });

  it('rename/merge in parallel with product edits (PATCH /admin/products): no tag is lost', async () => {
    const { b } = await admin('editor');
    const { id: categoryId } = await category('dog/dog-toys');
    const product = await makeProduct({ categoryId, tags: ['zz-p', 'zz-q'] });
    const tagsOf = async () =>
      [...(await prisma.product.findUniqueOrThrow({ where: { id: product.id } })).tags].sort();

    // A product edit that adds a tag, made from the form as loaded, racing a rename.
    for (let round = 0; round < 5; round++) {
      const loaded = await prisma.product.findUniqueOrThrow({ where: { id: product.id } });
      const from = loaded.tags.find((t) => t !== 'zz-q')!;
      const to = `zz-r${round}`;
      const added = `zz-s${round}`;
      const [rename, edit] = await Promise.all([
        b.post('/admin/tags/rename', { from, to }),
        b.patch(`/admin/products/${product.id}`, {
          version: loaded.version,
          tags: [...loaded.tags, added],
        }),
      ]);
      expect(rename.status).toBe(200);
      const tags = await tagsOf();
      if (edit.status === 200) {
        // The edit committed first; the rename then changed its result.
        expect(tags).toContain(added);
      } else {
        // The rename committed first: the stale form is refused, it cannot write `from` back.
        expect(errorOf(edit)).toEqual({ status: 409, code: 'VERSION_CONFLICT' });
        expect(tags).not.toContain(added);
      }
      expect(tags).toContain(to);
      expect(tags).not.toContain(from);
      expect(tags).toContain('zz-q');
    }

    // Two renames of different tags of the same product at once.
    const before = await tagsOf();
    const other = before.find((t) => t !== 'zz-q')!;
    await Promise.all([
      b.post('/admin/tags/rename', { from: 'zz-q', to: 'zz-t' }).expect(200),
      b.post('/admin/tags/rename', { from: other, to: 'zz-u' }).expect(200),
    ]);
    const after = await tagsOf();
    expect(after).toContain('zz-t');
    expect(after).toContain('zz-u');
    expect(after).not.toContain('zz-q');
    expect(after).not.toContain(other);

    // A form loaded BEFORE a merge cannot write the old tags back: the merge bumped the version.
    const loaded = await prisma.product.findUniqueOrThrow({ where: { id: product.id } });
    await b.post('/admin/tags/rename', { from: 'zz-t', to: 'zz-u' }).expect(200);
    const stale = await b.patch(`/admin/products/${product.id}`, {
      version: loaded.version,
      tags: loaded.tags,
    });
    expect(errorOf(stale)).toEqual({ status: 409, code: 'VERSION_CONFLICT' });
    expect(stale.body.details).toEqual({ currentVersion: loaded.version + 1 });
    expect(await tagsOf()).not.toContain('zz-t');
  });
});

/* ─── Attributes ──────────────────────────────────────────────────────────── */

describe('attributes', () => {
  it('create, edit labels/options; value and code immutable; used option/attribute → 409', async () => {
    const { b } = await admin('editor');
    const created = await b
      .post('/admin/attributes', {
        code: 'zzCoat',
        name: 'Coat',
        type: 'select',
        options: [
          { value: 'short', label: 'Short' },
          { value: 'long', label: 'Long' },
        ],
      })
      .expect(201);
    const attr = created.body as {
      id: string;
      options: Array<{ id: string; value: string; label: string }>;
    };
    expect(attr).toMatchObject({ code: 'zzCoat', version: 1 });
    expect(attr.options.map((o) => o.value)).toEqual(['short', 'long']);
    expect(
      errorOf(await b.post('/admin/attributes', { code: 'zzCoat', name: 'Again', type: 'text' })),
    ).toEqual({ status: 409, code: 'ATTRIBUTE_CODE_TAKEN' });

    const [short, long] = attr.options;
    const edited = await b
      .patch(`/admin/attributes/${attr.id}`, {
        version: 1,
        name: 'Coat length',
        options: [
          { id: long!.id, value: 'long', label: 'Long coat' },
          { id: short!.id, value: 'short', label: 'Short coat' },
          { value: 'wire', label: 'Wire' },
        ],
      })
      .expect(200);
    const editedOptions = (edited.body as typeof attr).options;
    expect(editedOptions.map((o) => `${o.value}:${o.label}`)).toEqual([
      'long:Long coat',
      'short:Short coat',
      'wire:Wire',
    ]);
    expect(
      errorOf(
        await b.patch(`/admin/attributes/${attr.id}`, {
          version: 2,
          options: [{ id: short!.id, value: 'shorter', label: 'x' }],
        }),
      ),
    ).toEqual({ status: 422, code: 'VALIDATION_FAILED' });
    expect(
      errorOf(await b.patch(`/admin/attributes/${attr.id}`, { version: 1, name: 'Stale' })),
    ).toEqual({ status: 409, code: 'VERSION_CONFLICT' });

    // An option in use cannot be removed; an attribute in use cannot be deleted.
    const flavor = await prisma.attribute.findUniqueOrThrow({
      where: { code: 'flavor' },
      include: { options: true },
    });
    const used = await prisma.productAttributeValue.findFirstOrThrow({
      where: { attributeId: flavor.id },
    });
    const res = await b.patch(`/admin/attributes/${flavor.id}`, {
      version: flavor.version,
      options: flavor.options
        .filter((o) => o.id !== used.optionId)
        .map((o) => ({ id: o.id, value: o.value, label: o.label })),
    });
    expect(errorOf(res)).toEqual({ status: 409, code: 'ATTRIBUTE_IN_USE' });
    expect(
      errorOf(await b.del(`/admin/attributes/${flavor.id}?version=${flavor.version}`)),
    ).toEqual({ status: 409, code: 'ATTRIBUTE_IN_USE' });
    await b.del(`/admin/attributes/${attr.id}?version=2`).expect(204);
    expect(await prisma.attribute.count({ where: { id: attr.id } })).toBe(0);
  });
});

/* ─── Media ───────────────────────────────────────────────────────────────── */

const image = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: '#668844' } });

let defaultJpeg: Buffer;

function uploadImage(b: Browser, purpose = 'category', file?: Buffer) {
  return b.upload(`/admin/media?purpose=${purpose}`, 'file', file ?? defaultJpeg, 'image.jpg');
}

const objectStatus = async (url: string) => (await fetch(url)).status;

describe('admin media', () => {
  beforeAll(async () => {
    defaultJpeg = await image(900, 700).jpeg().toBuffer();
  });

  it('upload: WebP under catalog/, EXIF/GPS stripped, audit row; SVG, polyglot, tiny and pixel bombs rejected', async () => {
    const { b, id } = await admin('editor');
    const original = await image(2600, 1300)
      .jpeg()
      .withExif({
        IFD0: { Copyright: 'secret-owner' },
        IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '23/1 48/1 0/1' },
      })
      .toBuffer();
    const res = await uploadImage(b, 'product', original).expect(201);
    expect(res.body).toEqual({
      id: expect.any(String),
      purpose: 'product',
      url: expect.stringMatching(
        new RegExp(`^${env.STORAGE_PUBLIC_URL}/catalog/[0-9a-f-]{36}\\.webp$`),
      ),
      width: 2000,
      height: 1000,
      bytes: expect.any(Number),
      createdAt: new Date(nowMs).toISOString(),
    });
    const stored = Buffer.from(await (await fetch(res.body.url)).arrayBuffer());
    const meta = await sharp(stored).metadata();
    expect([meta.format, meta.width, meta.exif]).toEqual(['webp', 2000, undefined]);
    expect(stored.includes('secret-owner')).toBe(false);
    expect(
      await prisma.auditLog.count({
        where: { adminUserId: id, action: 'media.uploaded', entityId: res.body.id },
      }),
    ).toBe(1);

    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>x</script></svg>');
    expect(errorOf(await uploadImage(b, 'product', svg))).toEqual({
      status: 415,
      code: 'UNSUPPORTED_FILE',
    });
    // JPEG magic bytes followed by HTML: passes the sniff, fails to decode.
    const polyglot = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
      Buffer.from('<html><script>alert(1)</script></html>'),
    ]);
    expect(errorOf(await uploadImage(b, 'product', polyglot))).toEqual({
      status: 415,
      code: 'UNSUPPORTED_FILE',
    });
    const tiny = await image(500, 500).png().toBuffer();
    expect(errorOf(await uploadImage(b, 'product', tiny))).toEqual({
      status: 422,
      code: 'VALIDATION_FAILED',
    });
    const bomb = await image(7000, 6000).png({ compressionLevel: 9 }).toBuffer();
    expect(bomb.length).toBeLessThan(10 * 1024 * 1024);
    expect(errorOf(await uploadImage(b, 'product', bomb))).toEqual({
      status: 415,
      code: 'UNSUPPORTED_FILE',
    });
    expect(errorOf(await uploadImage(b, 'avatar'))).toEqual({
      status: 422,
      code: 'VALIDATION_FAILED',
    });
    const handler = await admin('order_handler');
    expect(errorOf(await uploadImage(handler.b))).toEqual({ status: 403, code: 'FORBIDDEN' });
  });

  it('the DB write fails after the upload: the stored object is removed', async () => {
    const remove = vi.spyOn(StorageService.prototype, 'delete');
    const file = { buffer: await image(800, 800).jpeg().toBuffer(), size: 1 };
    file.size = file.buffer.length;
    // An admin id that does not exist: the media row's foreign key fails.
    await expect(
      app.get(MediaService).uploadCatalogImage(randomUUID(), 'category', file),
    ).rejects.toThrow();
    expect(remove).toHaveBeenCalledTimes(1);
    const key = remove.mock.calls[0]![0];
    expect(key).toMatch(/^catalog\/[0-9a-f-]{36}\.webp$/);
    expect(await objectStatus(`${env.STORAGE_PUBLIC_URL}/${key}`)).toBe(404);
  });

  it('sweep: unused upload deleted after 24 h; detached image after 7 days; an old order snapshot keeps it', async () => {
    const { b } = await admin('editor');
    const sweep = app.get(MediaSweepService);
    const orphan = (await uploadImage(b).expect(201)).body;
    const attached = (await uploadImage(b).expect(201)).body;
    const snapshot = (await uploadImage(b).expect(201)).body;

    // attached: used by a category, then replaced (detached) → 7-day grace.
    const toys = await category('dog/dog-toys');
    await b
      .patch(`/admin/categories/${toys.id}`, {
        version: toys.version,
        image: { mediaId: attached.id, alt: 'Toys' },
      })
      .expect(200);
    await b
      .patch(`/admin/categories/${toys.id}`, {
        version: toys.version + 1,
        image: { mediaId: snapshot.id, alt: 'Toys 2' },
      })
      .expect(200);
    expect(
      (await prisma.media.findUniqueOrThrow({ where: { id: attached.id } })).detachedAt,
    ).not.toBeNull();
    // snapshot: an old order's item shows it; then the category drops it too.
    const item = await prisma.orderItem.findFirstOrThrow();
    await prisma.orderItem.update({
      where: { id: item.id },
      data: { image: { url: snapshot.url, alt: 'x', width: 900, height: 700 } },
    });
    await b
      .patch(`/admin/categories/${toys.id}`, { version: toys.version + 2, image: null })
      .expect(200);

    const ids = [orphan.id, attached.id, snapshot.id];
    const alive = async () =>
      (await prisma.media.findMany({ where: { id: { in: ids } } })).map((m) => m.id).sort();
    const base = nowMs;
    nowMs = base + 23 * HOUR;
    await sweep.sweep();
    expect(await alive()).toEqual([...ids].sort());
    nowMs = base + 25 * HOUR;
    await sweep.sweep(); // the never-used upload only
    expect(await alive()).toEqual([attached.id, snapshot.id].sort());
    expect(await objectStatus(orphan.url)).toBe(404);
    expect(await objectStatus(attached.url)).toBe(200);

    nowMs = base + 6 * DAY;
    await sweep.sweep();
    expect(await alive()).toEqual([attached.id, snapshot.id].sort());
    nowMs = base + 8 * DAY;
    await sweep.sweep(); // the detached one; the old order's snapshot keeps the other
    expect(await alive()).toEqual([snapshot.id]);
    expect(await objectStatus(attached.url)).toBe(404);
    expect(await objectStatus(snapshot.url)).toBe(200);
  });

  it('attach vs sweep in parallel: attach first → the file stays; sweep first → attach is 422, nothing points at a deleted file', async () => {
    const { b } = await admin('editor');
    const db = app.get(PrismaService);
    const media = app.get(MediaService);
    const sweep = app.get(MediaSweepService);
    const later = new Date(nowMs + 2 * DAY);
    const toys = await category('dog/dog-toys');

    // 1. The attach transaction holds the media row; the sweep waits, then sees the reference.
    const first = (await uploadImage(b).expect(201)).body;
    let swept: Promise<boolean> | undefined;
    await db.$transaction(async (tx) => {
      const stored = await media.attach(tx, { mediaId: first.id, alt: 'kept' }, ['category']);
      swept = sweep.deleteIfUnused(first.id, later);
      await sleep(300);
      await tx.category.update({ where: { id: toys.id }, data: { image: stored } });
    });
    expect(await swept!).toBe(false);
    expect(await objectStatus(first.url)).toBe(200);

    // 2. The sweep holds the row; the attach (admin PATCH) waits, then finds no media → 422.
    const second = (await uploadImage(b).expect(201)).body;
    const current = await category('dog/dog-toys');
    let patch: Promise<{ status: number; body: { code?: string } }> | undefined;
    const deleted = await sweep.deleteIfUnused(second.id, later, async () => {
      patch = b
        .patch(`/admin/categories/${toys.id}`, {
          version: current.version,
          image: { mediaId: second.id, alt: 'too late' },
        })
        .then((r) => r);
      await sleep(300);
    });
    expect(deleted).toBe(true);
    expect(errorOf(await patch!)).toEqual({ status: 422, code: 'MEDIA_NOT_FOUND' });
    const after = await category('dog/dog-toys');
    expect((after.image as { url: string }).url).toBe(first.url);
    expect(after.version).toBe(current.version);
    expect(await objectStatus(second.url)).toBe(404);
  });
});

/* ─── Transaction size (keep last: adds many products) ─────────────────────── */

describe('category write size', () => {
  it('renaming a root category with 2 subcategories and 2000 products: one transaction, stats reported', async () => {
    const { b } = await admin('editor');
    const root = (await b.post('/admin/categories', { name: 'ZZ Big' }).expect(201)).body;
    const child = (
      await b.post('/admin/categories', { name: 'ZZ Big Child', parentId: root.id }).expect(201)
    ).body;
    await b.post('/admin/categories', { name: 'ZZ Big Leaf', parentId: child.id }).expect(201);
    await prisma.$executeRaw`
      INSERT INTO products (slug, name, short_description, description, category_id, status,
                            published_at, updated_at)
      SELECT 'zz-big-' || g, 'Big product ' || g, 'x', 'x', ${child.id}::uuid, 'active', now(),
             now()
      FROM generate_series(1, 2000) AS g`;
    await prisma.revalidationOutbox.deleteMany();

    const started = performance.now();
    const res = await b
      .patch(`/admin/categories/${root.id}`, { version: root.version, name: 'ZZ Huge' })
      .expect(200);
    const ms = Math.round(performance.now() - started);
    expect(res.body.stats).toMatchObject({
      subtreeCategories: 3,
      redirectsWritten: 0,
      productsRecomputed: 2000,
    });
    expect(res.body.stats.tagsQueued).toBe(2000 + 1 + 1 + 3);
    const [row] = await outbox();
    expect(row!.tags).toHaveLength(2005);
    const product = await prisma.product.findFirstOrThrow({ where: { slug: 'zz-big-1' } });
    expect(await searchable(product.id, 'huge')).toBe(true);
    if (process.env.CATALOG_REPORT) {
      process.stdout.write(
        `[catalog] category rename, 2000 products: ${ms} ms, ${JSON.stringify(res.body.stats)}\n`,
      );
    }

    // The POSTs that follow: 2005 tags → 32 requests of ≤ 64.
    await revalidation.dispatch();
    expect(calls).toHaveLength(32);
  });
});
