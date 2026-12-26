import { randomUUID } from 'node:crypto';

import type { NestExpressApplication } from '@nestjs/platform-express';
import { Redis } from 'ioredis';
import type { Response } from 'supertest';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { seedDemo } from '../prisma/seed/demo.js';
import { createApp } from '../src/bootstrap.js';
import type { Prisma, PrismaClient } from '../src/generated/prisma/client.js';
import { ContentScheduleService } from '../src/modules/content/content-schedule.service.js';
import { MediaSweepService } from '../src/modules/media/media-sweep.service.js';
import { loggedInAdmin } from './helpers/admin.js';
import type { Browser } from './helpers/customer.js';
import { createTestPrisma, truncateAll } from './helpers/db.js';
import { testEnv } from './helpers/test-env.js';

const START = Date.parse('2027-01-10T06:00:00.000Z');
let nowMs = START;
const clock = { now: () => new Date(nowMs) };
const stepClock = () => {
  nowMs += 30_000;
  return new Date(nowMs);
};
const env = testEnv({ RATE_LIMIT_GLOBAL_PER_MINUTE: '100000' });
const HOUR = 3600_000;
const DAY = 24 * HOUR;

let prisma: PrismaClient;
let app: NestExpressApplication;
let redis: Redis;
let editor: Browser;
let editorId: string;
let categoryId: string;
let liveProducts: string[];

const report = (name: string, value: unknown) => {
  if (process.env.ORDERS_REPORT) {
    process.stdout.write(`[content-admin] ${name}: ${JSON.stringify(value)}\n`);
  }
};
const errorOf = (res: Response) => ({
  status: res.status,
  code: (res.body as { code?: string } | undefined)?.code,
});
const fieldsOf = (res: Response) =>
  Object.keys(
    (res.body as { details?: { fieldErrors?: object } }).details?.fieldErrors ?? {},
  ).sort();

beforeAll(async () => {
  prisma = createTestPrisma();
  await truncateAll(prisma);
  await seedDemo(prisma);
  redis = new Redis(env.REDIS_URL);
  await redis.flushdb();
  app = await createApp(env, { clock });
  await app.init();
  categoryId = (await prisma.blogCategory.findFirstOrThrow({ orderBy: { slug: 'asc' } })).id;
  liveProducts = (
    await prisma.product.findMany({
      where: { status: 'active', deletedAt: null },
      orderBy: { id: 'asc' },
      take: 60,
      select: { id: true },
    })
  ).map((p) => p.id);
  // Seeded flash sales out of the way (overlap tests pick their own windows).
  await prisma.flashSale.updateMany({ data: { isActive: false } });
}, 120_000);

beforeEach(async () => {
  await redis.flushdb();
  nowMs += HOUR;
  await login();
});

/** Admin sessions end after 30 idle minutes: log in again after moving the clock. */
async function login() {
  const session = await loggedInAdmin(app, prisma, 'editor', stepClock);
  editor = session.b;
  editorId = session.id;
}

afterAll(async () => {
  await app?.close();
  await redis?.quit();
  await prisma?.$disconnect();
});

/* ─── Helpers ─── */

let mediaCounter = 0;
/** An admin upload row (the object itself is not needed by these tests). */
async function media(purpose: 'blog' | 'banner' | 'page', ageMs = 2 * DAY) {
  const key = `catalog/test-${++mediaCounter}-${randomUUID()}.webp`;
  return prisma.media.create({
    data: {
      purpose,
      ownerAdminId: editorId,
      storageKey: key,
      url: `${env.STORAGE_PUBLIC_URL}/${key}`,
      mimeType: 'image/webp',
      width: 1200,
      height: 800,
      bytes: 1000,
      createdAt: new Date(nowMs - ageMs),
    },
  });
}

let slugCounter = 0;
async function postBody(extra: object = {}) {
  const cover = await media('blog');
  return {
    title: `Post ${++slugCounter}`,
    slug: `test-post-${slugCounter}-${Date.now().toString(36)}`,
    excerpt: 'Short excerpt',
    cover: { mediaId: cover.id, alt: 'Cover' },
    categoryId,
    authorName: 'Editor',
    contentHtml: '<p>Hello</p>',
    ...extra,
  };
}

type PostView = { id: string; slug: string; version: number; contentHtml: string; status: string };
async function createPost(extra: object = {}): Promise<PostView> {
  const res = await editor.post('/admin/blog-posts', await postBody(extra)).expect(201);
  return (res.body as { item: PostView }).item;
}

async function bannerBody(extra: object = {}) {
  const image = await media('banner');
  return {
    title: 'Banner',
    image: { mediaId: image.id, alt: 'Banner' },
    href: '/shop/dog',
    placement: 'home_promo',
    ...extra,
  };
}

const outboxWith = async (tag: string) =>
  prisma.revalidationOutbox.count({ where: { tags: { has: tag } } });

/* ─── Article HTML ─── */

describe('Article HTML', () => {
  it('XSS is removed on write; target=_blank gets rel=noopener; the response says it changed', async () => {
    const dirty =
      '<h1>Title</h1><p onclick="alert(1)">Hi <a href="javascript:alert(1)">x</a> ' +
      '<a href="https://example.com" target="_blank">out</a></p>' +
      '<script>alert(1)</script><iframe src="https://evil.example"></iframe>' +
      '<svg onload="alert(1)"></svg><img src="/images/ok.webp" onerror="alert(1)">';
    const res = await editor.post('/admin/blog-posts', await postBody({ contentHtml: dirty }));
    expect(res.status).toBe(201);
    const body = res.body as { item: PostView; htmlAdjusted: boolean };
    expect(body.htmlAdjusted).toBe(true);
    const stored = await prisma.blogPost.findUniqueOrThrow({ where: { id: body.item.id } });
    expect(stored.contentHtml).toBe(
      'Title<p>Hi <a>x</a> <a href="https://example.com" target="_blank" rel="noopener noreferrer">' +
        'out</a></p><img src="/images/ok.webp" alt="" />',
    );
  });

  it('images: the media bucket and site paths only — look-alike domains and unknown uploads → 422', async () => {
    const evil = env.STORAGE_PUBLIC_URL.replace(/^(https?:\/\/)[^/]+/, '$1petshop-media.evil.com');
    for (const src of [
      'https://petshop-media.evil.com/petshop-media-test/a.webp',
      `${evil}/catalog/a.webp`,
      'https://evil.example/a.png',
      '//evil.example/a.png',
      'data:image/png;base64,AAAA',
    ]) {
      const res = await editor.post(
        '/admin/blog-posts',
        await postBody({ contentHtml: `<p>t</p><img src="${src}" alt="">` }),
      );
      expect(errorOf(res), src).toEqual({ status: 422, code: 'VALIDATION_FAILED' });
      expect(fieldsOf(res), src).toEqual(['contentHtml']);
    }
    // Inside the bucket but not an upload of this store.
    const unknown = `${env.STORAGE_PUBLIC_URL}/catalog/${randomUUID()}.webp`;
    const res = await editor.post(
      '/admin/blog-posts',
      await postBody({ contentHtml: `<img src="${unknown}" alt="">` }),
    );
    expect(fieldsOf(res)).toEqual(['contentHtml']);
    const upload = await media('blog');
    await editor
      .post(
        '/admin/blog-posts',
        await postBody({ contentHtml: `<img src="${upload.url}" alt="">` }),
      )
      .expect(201);
  });

  it('size limit; publishing empty content → 422; a published post cannot be emptied', async () => {
    // Over the field limit (100,000 characters) but inside the 100 KB body limit → 422.
    const long = await editor.post(
      '/admin/blog-posts',
      await postBody({ contentHtml: `<p>${'a'.repeat(99_995)}</p>` }),
    );
    expect(fieldsOf(long)).toEqual(['contentHtml']);
    // Over the body limit → 413 before any parsing.
    const huge = await editor.post(
      '/admin/blog-posts',
      await postBody({ contentHtml: `<p>${'a'.repeat(200_000)}</p>` }),
    );
    expect(huge.status).toBe(413);
    const post = await createPost({ contentHtml: '<script>x</script><p> </p>' });
    expect(post.contentHtml).toBe('<p> </p>');
    const empty = await editor.post(`/admin/blog-posts/${post.id}/publish`, {
      version: post.version,
    });
    expect(errorOf(empty)).toEqual({ status: 422, code: 'VALIDATION_FAILED' });
    const filled = (
      await editor
        .patch(`/admin/blog-posts/${post.id}`, {
          version: post.version,
          contentHtml: '<p>Text</p>',
        })
        .expect(200)
    ).body as { item: PostView };
    const published = (
      await editor
        .post(`/admin/blog-posts/${post.id}/publish`, { version: filled.item.version })
        .expect(200)
    ).body as PostView;
    expect(published.status).toBe('published');
    const emptied = await editor.patch(`/admin/blog-posts/${post.id}`, {
      version: published.version,
      contentHtml: '<iframe></iframe>',
    });
    expect(fieldsOf(emptied)).toEqual(['contentHtml']);
  });

  it('slug: a draft changes without a redirect; a published post redirects and revalidates both', async () => {
    const draft = await createPost();
    const renamed = (
      await editor
        .patch(`/admin/blog-posts/${draft.id}`, { version: draft.version, slug: `${draft.slug}-x` })
        .expect(200)
    ).body as { item: PostView };
    expect(await prisma.slugRedirect.count({ where: { targetId: draft.id } })).toBe(0);

    const published = (
      await editor
        .post(`/admin/blog-posts/${draft.id}/publish`, { version: renamed.item.version })
        .expect(200)
    ).body as PostView;
    const before = await outboxWith(`blog-post:${published.slug}`);
    const moved = (
      await editor
        .patch(`/admin/blog-posts/${draft.id}`, {
          version: published.version,
          slug: `${draft.slug}-y`,
        })
        .expect(200)
    ).body as { item: PostView };
    expect(moved.item.slug).toBe(`${draft.slug}-y`);
    const resolved = await request(app.getHttpServer())
      .get('/api/v1/slug-redirects/resolve')
      .query({ type: 'blog_post', slug: published.slug })
      .expect(200);
    expect(resolved.body).toEqual({ type: 'blog_post', slug: `${draft.slug}-y` });
    expect(await outboxWith(`blog-post:${published.slug}`)).toBe(before + 1);
    expect(await outboxWith(`blog-post:${draft.slug}-y`)).toBeGreaterThan(0);
  });

  it('pages: slug fixed, publish/unpublish, public GET follows; FAQ answers are plain text', async () => {
    const page = (
      await editor
        .post('/admin/pages', { slug: 'test-page', title: 'Test', contentHtml: '<p>Body</p>' })
        .expect(201)
    ).body as { item: { id: string; version: number } };
    await request(app.getHttpServer()).get('/api/v1/pages/test-page').expect(404);
    const changeSlug = await editor.patch(`/admin/pages/${page.item.id}`, {
      version: page.item.version,
      slug: 'other',
    });
    expect(errorOf(changeSlug)).toEqual({ status: 422, code: 'VALIDATION_FAILED' });
    const published = (
      await editor
        .post(`/admin/pages/${page.item.id}/publish`, { version: page.item.version })
        .expect(200)
    ).body as { version: number };
    const pub = await request(app.getHttpServer()).get('/api/v1/pages/test-page').expect(200);
    expect((pub.body as { contentHtml: string }).contentHtml).toBe('<p>Body</p>');
    await editor
      .post(`/admin/pages/${page.item.id}/unpublish`, { version: published.version })
      .expect(200);
    await request(app.getHttpServer()).get('/api/v1/pages/test-page').expect(404);

    const faq = (
      await editor
        .post('/admin/faqs', { group: 'Orders', question: 'Q?', answer: '<b>Bold</b> & <script>' })
        .expect(201)
    ).body as { answer: string };
    expect(faq.answer).toBe('<b>Bold</b> & <script>');
  });
});

/* ─── Banners & flash sales ─── */

describe('Banners and flash sales', () => {
  it('banner links: site paths and https only', async () => {
    for (const href of [
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      'data:text/html,x',
      '//evil.example',
      '/\\evil.example',
      'http://example.com',
      'https://user:pw@example.com',
      'shop/dog',
    ]) {
      const res = await editor.post('/admin/banners', await bannerBody({ href }));
      expect(fieldsOf(res), href).toEqual(['href']);
    }
    for (const href of ['/shop/dog?sort=new', 'https://example.com/sale']) {
      await editor.post('/admin/banners', await bannerBody({ href })).expect(201);
    }
    const window = await editor.post(
      '/admin/banners',
      await bannerBody({
        startsAt: new Date(nowMs + DAY).toISOString(),
        endsAt: new Date(nowMs + DAY).toISOString(),
      }),
    );
    expect(fieldsOf(window)).toEqual(['endsAt']);
  });

  it('flash sale overlap → 409; only live products; at most 50', async () => {
    const base = nowMs + 30 * DAY;
    const sale = (startH: number, endH: number, extra: object = {}) => ({
      title: 'Sale',
      startsAt: new Date(base + startH * HOUR).toISOString(),
      endsAt: new Date(base + endH * HOUR).toISOString(),
      productIds: liveProducts.slice(0, 2),
      ...extra,
    });
    await editor.post('/admin/flash-sales', sale(0, 10)).expect(201);
    expect(errorOf(await editor.post('/admin/flash-sales', sale(9, 20)))).toEqual({
      status: 409,
      code: 'FLASH_SALE_OVERLAP',
    });
    await editor.post('/admin/flash-sales', sale(10, 20)).expect(201); // touching is fine
    await editor.post('/admin/flash-sales', sale(5, 15, { isActive: false })).expect(201);
    const archived = await prisma.product.update({
      where: { id: liveProducts.at(-1)! },
      data: { status: 'archived' },
    });
    const notLive = await editor.post(
      '/admin/flash-sales',
      sale(100, 110, { productIds: [archived.id] }),
    );
    expect(fieldsOf(notLive)).toEqual(['productIds']);
    const tooMany = await editor.post(
      '/admin/flash-sales',
      sale(100, 110, { productIds: Array.from({ length: 51 }, () => randomUUID()) }),
    );
    expect(fieldsOf(tooMany)).toEqual(['productIds']);
  });

  it('two parallel overlapping flash sales → exactly 1 created, 1 × 409 (×5 rounds)', async () => {
    const rounds: Array<Record<string, number>> = [];
    for (let round = 0; round < 5; round++) {
      const base = nowMs + (60 + round * 3) * DAY;
      const body = (offsetH: number) => ({
        title: `Race ${round}`,
        startsAt: new Date(base + offsetH * HOUR).toISOString(),
        endsAt: new Date(base + (offsetH + 24) * HOUR).toISOString(),
        productIds: liveProducts.slice(0, 3),
      });
      const results = await Promise.all([
        editor.post('/admin/flash-sales', body(0)),
        editor.post('/admin/flash-sales', body(12)),
      ]);
      const tally: Record<string, number> = {};
      for (const r of results) {
        const key = r.status < 300 ? String(r.status) : `${r.status} ${errorOf(r).code}`;
        tally[key] = (tally[key] ?? 0) + 1;
      }
      rounds.push(tally);
      expect(tally).toEqual({ '201': 1, '409 FLASH_SALE_OVERLAP': 1 });
    }
    report('flash sale race', rounds);
  });
});

/* ─── Schedule job ─── */

describe('content-schedule job', () => {
  it('each start/end is revalidated exactly once, after a 2 h outage too; parallel runs do not duplicate', async () => {
    const job = app.get(ContentScheduleService);
    await job.run(); // cursor = now
    const startsAt = new Date(nowMs + 10 * 60_000);
    const endsAt = new Date(nowMs + 3 * HOUR);
    await editor
      .post(
        '/admin/banners',
        await bannerBody({ startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString() }),
      )
      .expect(201);
    const jobRows = async () =>
      prisma.revalidationOutbox.count({ where: { tags: { equals: ['content'] } } });
    const before = await jobRows();

    nowMs += 2 * HOUR; // the server was down; the start passed meanwhile (no admin call after)
    const first = await job.run();
    expect(first).toMatchObject({ banners: 1, flashSales: 0, tags: ['content'] });
    expect(await jobRows()).toBe(before + 1);
    expect(await job.run()).toBeNull(); // same moment: nothing left
    nowMs += 60_000;
    expect((await job.run())?.tags).toEqual([]); // nothing passed in this minute
    expect(await jobRows()).toBe(before + 1);

    nowMs += 2 * HOUR; // the end passes
    const runs = await Promise.all([job.run(), job.run(), job.run()]);
    const withTags = runs.filter((r) => r?.tags.length);
    expect(withTags).toHaveLength(1);
    expect(await jobRows()).toBe(before + 2);
    report(
      'schedule runs',
      runs.map((r) => (r ? r.tags : null)),
    );
  });

  it('a flash sale start revalidates content and products once', async () => {
    const job = app.get(ContentScheduleService);
    await job.run();
    await editor
      .post('/admin/flash-sales', {
        title: 'Soon',
        startsAt: new Date(nowMs + 5 * 60_000).toISOString(),
        endsAt: new Date(nowMs + 90 * 60_000).toISOString(),
        productIds: liveProducts.slice(0, 1),
      })
      .expect(201);
    const rows = async () =>
      prisma.revalidationOutbox.count({ where: { tags: { equals: ['content', 'products'] } } });
    const before = await rows();
    nowMs += 10 * 60_000;
    const [a, b] = await Promise.all([job.run(), job.run()]);
    expect([a, b].filter((r) => r?.flashSales)).toHaveLength(1);
    expect(await rows()).toBe(before + 1);
  });
});

/* ─── Media sweep ─── */

describe('Media sweep with content', () => {
  it('an image in a blog body stays; removed from the body it goes 7 days later', async () => {
    const sweep = app.get(MediaSweepService);
    const inBody = await media('blog', 3 * DAY);
    const post = await createPost({ contentHtml: `<p>x</p><img src="${inBody.url}" alt="">` });
    expect(
      (await prisma.media.findUniqueOrThrow({ where: { id: inBody.id } })).detachedAt,
    ).toBeNull();
    nowMs += 10 * DAY;
    await sweep.sweep();
    expect(await prisma.media.findUnique({ where: { id: inBody.id } })).not.toBeNull();

    await login();
    const current = await prisma.blogPost.findUniqueOrThrow({ where: { id: post.id } });
    await editor
      .patch(`/admin/blog-posts/${post.id}`, { version: current.version, contentHtml: '<p>x</p>' })
      .expect(200);
    const detached = await prisma.media.findUniqueOrThrow({ where: { id: inBody.id } });
    expect(detached.detachedAt?.getTime()).toBe(nowMs);
    nowMs += 6 * DAY;
    await sweep.sweep();
    expect(await prisma.media.findUnique({ where: { id: inBody.id } })).not.toBeNull();
    nowMs += 1 * DAY + 60_000;
    await sweep.sweep();
    expect(await prisma.media.findUnique({ where: { id: inBody.id } })).toBeNull();
  });

  it('kept while anything uses it: banner desktop + mobile, page body, a review image, another post', async () => {
    const sweep = app.get(MediaSweepService);
    const desktop = await media('banner', 30 * DAY);
    const mobile = await media('banner', 30 * DAY);
    const pageImage = await media('page', 30 * DAY);
    const shared = await media('blog', 30 * DAY);
    const reviewed = await media('blog', 30 * DAY);
    await editor
      .post(
        '/admin/banners',
        await bannerBody({
          image: { mediaId: desktop.id, alt: 'd' },
          mobileImage: { mediaId: mobile.id, alt: 'm' },
        }),
      )
      .expect(201);
    await editor
      .post('/admin/pages', {
        slug: `img-page-${Date.now().toString(36)}`,
        title: 'Img',
        contentHtml: `<img src="${pageImage.url}" alt="">`,
      })
      .expect(201);
    const a = await createPost({ contentHtml: `<img src="${shared.url}" alt="">` });
    await createPost({ contentHtml: `<img src="${shared.url}" alt="">` });
    // Post A drops it (detached), post B still shows it.
    await editor
      .patch(`/admin/blog-posts/${a.id}`, { version: a.version, contentHtml: '<p>x</p>' })
      .expect(200);
    const review = await prisma.review.findFirstOrThrow();
    await prisma.review.update({
      where: { id: review.id },
      data: { images: [{ url: reviewed.url, alt: '', width: 1, height: 1 }] },
    });
    await prisma.media.updateMany({
      where: { id: { in: [desktop.id, mobile.id, pageImage.id, shared.id, reviewed.id] } },
      data: { detachedAt: new Date(nowMs - 30 * DAY) },
    });
    await sweep.sweep();
    const left = await prisma.media.count({
      where: { id: { in: [desktop.id, mobile.id, pageImage.id, shared.id, reviewed.id] } },
    });
    expect(left).toBe(5);
  });
});

/* ─── Settings at startup ─── */

describe('Settings problems', () => {
  it('a bad settings row: the app still starts, logs it and /health/ready lists it until fixed', async () => {
    const row = await prisma.setting.findUniqueOrThrow({ where: { key: 'catalog' } });
    const good = row.value as Prisma.InputJsonObject;
    await prisma.setting.update({
      where: { key: 'catalog' },
      data: { value: { ...good, pageSize: 999 } },
    });
    const second = await createApp(env, { clock });
    try {
      await second.init();
      const ready = await request(second.getHttpServer()).get('/health/ready').expect(200);
      const problems = (ready.body as { problems: Record<string, string[]> }).problems;
      expect(problems.settings).toEqual([expect.stringMatching(/^catalog: pageSize /)]);
      // Other routes keep working.
      await request(second.getHttpServer()).get('/api/v1/banners?placement=home_hero').expect(200);
    } finally {
      await prisma.setting.update({ where: { key: 'catalog' }, data: { value: good } });
    }
    const fixed = await request(second.getHttpServer()).get('/health/ready').expect(200);
    expect((fixed.body as { problems: Record<string, string[]> }).problems.settings).toEqual([]);
    await second.close();
  });
});

/* ─── Permissions ─── */

describe('Content permissions', () => {
  it('order_handler cannot touch content; editor can', async () => {
    const handler = (await loggedInAdmin(app, prisma, 'order_handler', stepClock)).b;
    for (const path of [
      '/admin/banners',
      '/admin/flash-sales',
      '/admin/blog-posts',
      '/admin/blog-categories',
      '/admin/pages',
      '/admin/faqs',
    ]) {
      expect(errorOf(await handler.get(path)), path).toEqual({ status: 403, code: 'FORBIDDEN' });
      await editor.get(path).expect(200);
    }
  });
});
