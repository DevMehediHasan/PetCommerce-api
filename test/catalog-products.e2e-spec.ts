import { randomUUID } from 'node:crypto';

import type { NestExpressApplication } from '@nestjs/platform-express';
import { Redis } from 'ioredis';
import sharp from 'sharp';
import type { Response } from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { seedDemo } from '../prisma/seed/demo.js';
import type { CreateOrderResponse, Order, Paginated } from '../src/contract/types/index.js';
import { createApp } from '../src/bootstrap.js';
import type { PrismaClient } from '../src/generated/prisma/client.js';
import type {
  AdminProductListItem,
  AdminProductView,
} from '../src/modules/catalog/admin/admin-products.service.js';
import { loggedInAdmin } from './helpers/admin.js';
import { type Browser, browser, newCustomer } from './helpers/customer.js';
import { createTestPrisma, truncateAll } from './helpers/db.js';
import { testEnv } from './helpers/test-env.js';

const START = Date.parse('2026-12-26T06:00:00.000Z');
let nowMs = START;
const clock = { now: () => new Date(nowMs) };
const stepClock = () => {
  nowMs += 30_000;
  return new Date(nowMs);
};
const env = testEnv({ RATE_LIMIT_GLOBAL_PER_MINUTE: '100000' });

let prisma: PrismaClient;
let app: NestExpressApplication;
let redis: Redis;
let jpeg: Buffer;
let location: { divisionId: string; districtId: string; areaId: string };
let categoryId: string;

/** Prints race outcomes when ORDERS_REPORT=1 (for the phase summary). */
const report = (name: string, value: unknown) => {
  if (process.env.ORDERS_REPORT) {
    process.stdout.write(`[concurrency] ${name}: ${JSON.stringify(value)}\n`);
  }
};

beforeAll(async () => {
  prisma = createTestPrisma();
  await truncateAll(prisma);
  await seedDemo(prisma);
  redis = new Redis(env.REDIS_URL);
  await redis.flushdb();
  app = await createApp(env, { clock });
  await app.init();
  jpeg = await sharp({ create: { width: 800, height: 800, channels: 3, background: '#336699' } })
    .jpeg()
    .toBuffer();
  const orders = await prisma.setting.findUniqueOrThrow({ where: { key: 'orders' } });
  await prisma.setting.update({
    where: { key: 'orders' },
    data: { value: { ...(orders.value as object), maxPendingCodOrders: 1000 } },
  });
  const area = await prisma.area.findFirstOrThrow({
    where: { shippingZone: 'inside_dhaka' },
    include: { district: true },
    orderBy: { name: 'asc' },
  });
  location = { divisionId: area.district.divisionId, districtId: area.districtId, areaId: area.id };
  categoryId = (await prisma.category.findUniqueOrThrow({ where: { path: 'dog/dog-toys' } })).id;
}, 120_000);

beforeEach(async () => {
  await redis.flushdb();
  await prisma.revalidationOutbox.deleteMany();
});

afterAll(async () => {
  await app?.close();
  await redis?.quit();
  await prisma?.$disconnect();
});

/* ─── Helpers ─────────────────────────────────────────────────────────────── */

type Role = 'admin' | 'manager' | 'editor' | 'order_handler';
const admin = (role: Role = 'manager') => loggedInAdmin(app, prisma, role, stepClock);
const view = (res: Response) => res.body as AdminProductView;
const errorOf = (res: Response) => ({
  status: res.status,
  code: (res.body as { code?: string } | undefined)?.code,
});
const tally = (responses: Response[]) => {
  const out: Record<string, number> = {};
  for (const r of responses) {
    const k = r.status < 300 ? String(r.status) : `${r.status} ${errorOf(r).code}`;
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
};
const stockOf = async (id: string) =>
  (await prisma.productVariant.findUniqueOrThrow({ where: { id } })).stock;
const ledgerSum = async (variantId: string) =>
  (await prisma.inventoryMovement.aggregate({ where: { variantId }, _sum: { delta: true } }))._sum
    .delta ?? 0;
/** Outbox rows that name this product's page. */
const productRows = async (slug: string) =>
  (await prisma.revalidationOutbox.findMany()).filter((row) =>
    row.tags.includes(`product:${slug}`),
  );

let seq = 0;
let phoneCounter = 0;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const newPhone = () => `0181${String(++phoneCounter).padStart(7, '0')}`;

/** A draft (editor or manager) → gallery → variants (manager) → published. */
async function liveProduct(
  b: Browser,
  options: { stock?: number | number[]; price?: number; publish?: boolean } = {},
): Promise<AdminProductView> {
  const n = ++seq;
  let product = view(
    await b
      .post('/admin/products', {
        name: `Zz Chew Toy ${n}`,
        shortDescription: 'A tough toy.',
        description: 'Line one.\nLine two.',
        categoryId,
        tags: ['zz-toy'],
      })
      .expect(201),
  );
  const media = (await b.upload('/admin/media?purpose=product', 'file', jpeg, 'a.jpg').expect(201))
    .body as { id: string };
  product = view(
    await b
      .put(`/admin/products/${product.id}/images`, {
        version: product.version,
        images: [{ mediaId: media.id, alt: 'Front' }],
      })
      .expect(200),
  );
  const stocks = Array.isArray(options.stock) ? options.stock : [options.stock ?? 10];
  for (const [i, stock] of stocks.entries()) {
    product = view(
      await b
        .post(`/admin/products/${product.id}/variants`, {
          version: product.version,
          sku: `ZZ-${n}-${i}-${randomUUID().slice(0, 6)}`,
          name: `Size ${i}`,
          price: options.price ?? 50_000,
          initialStock: stock,
        })
        .expect(201),
    );
  }
  if (options.publish === false) return product;
  return view(
    await b.post(`/admin/products/${product.id}/publish`, { version: product.version }).expect(200),
  );
}

const orderBody = (phone: string, items: Array<{ variantId: string; quantity: number }>) => ({
  items,
  shippingAddress: {
    fullName: 'Rahim Uddin',
    phone,
    ...location,
    addressLine: 'House 12, Road 5',
  },
  paymentMethod: 'cod',
  captchaToken: 'test',
});

async function customer() {
  return newCustomer(app, newPhone());
}

function place(
  c: { b: Browser; phone: string },
  variantId: string,
  quantity = 1,
  over: object = {},
) {
  return c.b
    .post('/orders', { ...orderBody(c.phone, [{ variantId, quantity }]), ...over })
    .set('Idempotency-Key', randomUUID());
}
const created = (res: Response) => (res.body as CreateOrderResponse).order;

/* ─── Product CRUD, permissions, validation ───────────────────────────────── */

describe('products: create, edit, permissions', () => {
  it('editor: draft without price; no endpoint lets an editor set price, compare-at or stock', async () => {
    const editor = await admin('editor');
    const manager = await admin('manager');

    // Draft: no variants, plain text kept (control characters removed).
    const draft = view(
      await editor.b
        .post('/admin/products', {
          name: 'Zz Editor Draft',
          shortDescription: 'Short\u0007 text',
          description: '<b>not html</b>\r\nsecond line',
          categoryId,
        })
        .expect(201),
    );
    expect(draft).toMatchObject({
      status: 'draft',
      slug: 'zz-editor-draft',
      shortDescription: 'Short text',
      description: '<b>not html</b>\nsecond line',
      variants: [],
      version: 1,
      publishedAt: null,
    });

    // Price / stock keys on the product form: unknown keys → 422 (create and PATCH).
    for (const extra of [{ price: 100 }, { compareAtPrice: 200 }, { stock: 5 }]) {
      expect(
        errorOf(
          await editor.b.post('/admin/products', {
            name: 'Zz Sneaky',
            shortDescription: 's',
            description: 'd',
            categoryId,
            ...extra,
          }),
        ),
      ).toEqual({ status: 422, code: 'VALIDATION_FAILED' });
      expect(
        errorOf(await editor.b.patch(`/admin/products/${draft.id}`, { version: 1, ...extra })),
      ).toEqual({ status: 422, code: 'VALIDATION_FAILED' });
    }

    // Variant create always sets a price: 403 for editors (even without stock).
    expect(
      errorOf(
        await editor.b.post(`/admin/products/${draft.id}/variants`, {
          version: 1,
          sku: 'ZZ-EDITOR-1',
          name: 'One',
          price: 10_000,
        }),
      ),
    ).toEqual({ status: 403, code: 'FORBIDDEN' });

    const product = await liveProduct(manager.b, { stock: 5 });
    const variant = product.variants[0]!;
    // Variant PATCH: price / compareAt → 403; stock key → 422; name → 200.
    for (const body of [{ price: 40_000 }, { compareAtPrice: 90_000 }, { compareAtPrice: null }]) {
      expect(
        errorOf(
          await editor.b.patch(`/admin/variants/${variant.id}`, {
            version: product.version,
            ...body,
          }),
        ),
      ).toEqual({ status: 403, code: 'FORBIDDEN' });
    }
    for (const body of [{ stock: 99 }, { initialStock: 99 }]) {
      expect(
        errorOf(
          await editor.b.patch(`/admin/variants/${variant.id}`, {
            version: product.version,
            ...body,
          }),
        ),
      ).toEqual({ status: 422, code: 'VALIDATION_FAILED' });
    }
    // Stock adjustments: inventory.adjust only.
    expect(
      errorOf(
        await editor.b.post(`/admin/variants/${variant.id}/stock-adjustments`, {
          delta: 5,
          reason: 'restock',
          note: 'n',
        }),
      ),
    ).toEqual({ status: 403, code: 'FORBIDDEN' });
    const renamed = view(
      await editor.b
        .patch(`/admin/variants/${variant.id}`, { version: product.version, name: 'Large' })
        .expect(200),
    );
    expect(renamed.variants[0]).toMatchObject({ name: 'Large', price: 50_000, stock: 5 });
    expect(await stockOf(variant.id)).toBe(5);

    // Order handler: read only.
    const handler = await admin('order_handler');
    await handler.b.get(`/admin/products/${product.id}`).expect(200);
    expect(
      errorOf(
        await handler.b.patch(`/admin/products/${product.id}`, {
          version: renamed.version,
          name: 'x',
        }),
      ),
    ).toEqual({ status: 403, code: 'FORBIDDEN' });
  });

  it('variant create with initial stock needs inventory.adjust; ledger row "restock"', async () => {
    const { b, id } = await admin('manager');
    const product = await liveProduct(b, { stock: 7 });
    const variant = product.variants[0]!;
    const moves = await prisma.inventoryMovement.findMany({ where: { variantId: variant.id } });
    expect(moves.map((m) => [m.reason, m.delta, m.stockAfter, m.adminUserId, m.note])).toEqual([
      ['restock', 7, 7, id, 'Initial stock'],
    ]);
    expect(
      await prisma.auditLog.count({ where: { entityId: variant.id, action: 'variant.created' } }),
    ).toBe(1);
  });

  it('price rules: integer poisha > 0, compare-at above price, SKU unique (deleted included, any case)', async () => {
    const { b } = await admin('manager');
    let product = await liveProduct(b, { stock: [3, 3] });
    const [first, second] = product.variants;
    const create = (body: object) =>
      b.post(`/admin/products/${product.id}/variants`, {
        version: product.version,
        sku: `ZZ-RULES-${randomUUID().slice(0, 6)}`,
        name: 'X',
        price: 10_000,
        ...body,
      });
    for (const body of [
      { price: 100.5 },
      { price: 0 },
      { price: -100 },
      { price: '10000' },
      { compareAtPrice: 10_000 },
      { compareAtPrice: 9_000 },
      { compareAtPrice: 12_000.5 },
    ]) {
      expect(errorOf(await create(body))).toEqual({ status: 422, code: 'VALIDATION_FAILED' });
    }
    // PATCH: a compare-at not above the (current or new) price.
    for (const body of [{ compareAtPrice: 50_000 }, { price: 70_000, compareAtPrice: 60_000 }]) {
      const res = await b.patch(`/admin/variants/${first!.id}`, {
        version: product.version,
        ...body,
      });
      expect(errorOf(res)).toEqual({ status: 422, code: 'VALIDATION_FAILED' });
      expect(Object.keys(res.body.details.fieldErrors)).toEqual(['compareAtPrice']);
    }
    product = view(
      await b
        .patch(`/admin/variants/${first!.id}`, {
          version: product.version,
          price: 45_000,
          compareAtPrice: 60_000,
        })
        .expect(200),
    );
    // Lowering the price below a compare-at stays valid; raising it to the compare-at does not.
    expect(
      errorOf(
        await b.patch(`/admin/variants/${first!.id}`, { version: product.version, price: 60_000 }),
      ),
    ).toEqual({ status: 422, code: 'VALIDATION_FAILED' });

    // Duplicate SKU: live, other case, soft-deleted.
    const dup = await create({ sku: second!.sku.toLowerCase() });
    expect(errorOf(dup)).toEqual({ status: 409, code: 'SKU_TAKEN' });
    await b.del(`/admin/variants/${second!.id}?version=${product.version}`).expect(204);
    product = view(await b.get(`/admin/products/${product.id}`).expect(200));
    expect(errorOf(await create({ sku: second!.sku }))).toEqual({
      status: 409,
      code: 'SKU_TAKEN',
    });
    expect(
      errorOf(
        await b.patch(`/admin/variants/${first!.id}`, {
          version: product.version,
          sku: second!.sku,
        }),
      ),
    ).toEqual({ status: 409, code: 'SKU_TAKEN' });
    // Nothing of the failed attempts was written.
    expect(await prisma.productVariant.count({ where: { productId: product.id } })).toBe(2);
  });

  it('two admins PATCH the same version ×10 in parallel: exactly one 200, the rest 409 with currentVersion', async () => {
    const { b } = await admin('manager');
    const other = await admin('editor');
    const product = await liveProduct(b);
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        (i % 2 ? other.b : b).patch(`/admin/products/${product.id}`, {
          version: product.version,
          name: `Zz Racing Name ${i}`,
        }),
      ),
    );
    report('product PATCH ×10 same version', tally(results));
    expect(tally(results)).toEqual({ '200': 1, '409 VERSION_CONFLICT': 9 });
    for (const r of results.filter((r) => r.status === 409)) {
      expect(r.body.details).toEqual({ currentVersion: product.version + 1 });
    }
    const winner = results.find((r) => r.status === 200)!;
    const row = await prisma.product.findUniqueOrThrow({ where: { id: product.id } });
    expect(row.name).toBe(view(winner).name);
    expect(row.version).toBe(product.version + 1);
    expect(
      await prisma.auditLog.count({ where: { entityId: product.id, action: 'product.updated' } }),
    ).toBe(1);
  });

  it('publish validation: every reason at once; publish sets published_at once; slug change of a published product redirects', async () => {
    const { b } = await admin('manager');
    const draft = view(
      await b
        .post('/admin/products', {
          name: 'Zz Not Ready',
          shortDescription: 's',
          description: 'd',
          categoryId,
        })
        .expect(201),
    );
    const res = await b.post(`/admin/products/${draft.id}/publish`, { version: draft.version });
    expect(errorOf(res)).toEqual({ status: 422, code: 'PRODUCT_NOT_PUBLISHABLE' });
    expect(res.body.details.reasons).toEqual([
      'Add at least one variant.',
      'Add at least one image.',
    ]);
    // Inactive category.
    const ready = await liveProduct(b, { publish: false });
    await prisma.category.update({ where: { id: categoryId }, data: { isActive: false } });
    try {
      const inactive = await b.post(`/admin/products/${ready.id}/publish`, {
        version: ready.version,
      });
      expect(errorOf(inactive)).toEqual({ status: 422, code: 'PRODUCT_NOT_PUBLISHABLE' });
      expect(inactive.body.details.reasons).toEqual([
        'The category (or one of its parents) is inactive or deleted.',
      ]);
    } finally {
      await prisma.category.update({ where: { id: categoryId }, data: { isActive: true } });
    }
    let live = view(
      await b.post(`/admin/products/${ready.id}/publish`, { version: ready.version }).expect(200),
    );
    expect(live.status).toBe('active');
    const firstPublished = live.publishedAt;
    expect(firstPublished).not.toBeNull();
    // Publishing twice → 409; unpublish + publish keeps the first published_at.
    expect(
      errorOf(await b.post(`/admin/products/${ready.id}/publish`, { version: live.version })),
    ).toEqual({ status: 409, code: 'CONFLICT' });
    live = view(
      await b.post(`/admin/products/${ready.id}/unpublish`, { version: live.version }).expect(200),
    );
    stepClock();
    live = view(
      await b.post(`/admin/products/${ready.id}/publish`, { version: live.version }).expect(200),
    );
    expect(live.publishedAt).toBe(firstPublished);

    // Slug change of a published product: redirect + both pages revalidated.
    await prisma.revalidationOutbox.deleteMany();
    const oldSlug = live.slug;
    const renamed = view(
      await b
        .patch(`/admin/products/${ready.id}`, { version: live.version, slug: `${oldSlug}-new` })
        .expect(200),
    );
    expect(renamed.slug).toBe(`${oldSlug}-new`);
    const anon = await browser(app);
    const resolved = await anon
      .get(`/slug-redirects/resolve?type=product&slug=${oldSlug}`)
      .expect(200);
    expect(resolved.body).toMatchObject({ slug: `${oldSlug}-new` });
    const tags = new Set((await prisma.revalidationOutbox.findMany()).flatMap((r) => r.tags));
    for (const tag of [
      `product:${oldSlug}`,
      `product:${oldSlug}-new`,
      'products',
      'category:dog',
      'category:dog/dog-toys',
    ]) {
      expect(tags).toContain(tag);
    }
  });

  it('status changes revalidate product, listing, category chain and brand tags', async () => {
    const { b } = await admin('manager');
    const brand = await prisma.brand.findFirstOrThrow({ where: { deletedAt: null } });
    let product = await liveProduct(b, { publish: false });
    product = view(
      await b
        .patch(`/admin/products/${product.id}`, { version: product.version, brandId: brand.id })
        .expect(200),
    );
    // A draft edit revalidates nothing (nothing public changed).
    expect(await prisma.revalidationOutbox.count()).toBe(0);
    const expected = [
      `product:${product.slug}`,
      'products',
      'category:dog',
      'category:dog/dog-toys',
    ];
    for (const action of ['publish', 'unpublish', 'publish', 'archive'] as const) {
      await prisma.revalidationOutbox.deleteMany();
      product = view(
        await b
          .post(`/admin/products/${product.id}/${action}`, { version: product.version })
          .expect(200),
      );
      const tags = new Set((await prisma.revalidationOutbox.findMany()).flatMap((r) => r.tags));
      for (const tag of expected) expect(tags, action).toContain(tag);
      expect(
        [...tags].some((t) => t.startsWith('brand') || t === 'brands'),
        action,
      ).toBe(true);
    }
    // restore: archived → draft, not public before or after → nothing.
    await prisma.revalidationOutbox.deleteMany();
    product = view(
      await b
        .post(`/admin/products/${product.id}/restore`, { version: product.version })
        .expect(200),
    );
    expect(product.status).toBe('draft');
    expect(await prisma.revalidationOutbox.count()).toBe(0);
  });

  it('gallery: order = position, first is primary, alt required, a variant image must stay in the gallery', async () => {
    const { b } = await admin('manager');
    let product = await liveProduct(b);
    const upload = async () =>
      (
        (await b.upload('/admin/media?purpose=product', 'file', jpeg, 'b.jpg').expect(201))
          .body as { id: string }
      ).id;
    const [m2, m3] = [await upload(), await upload()];
    const first = product.images[0]!;
    product = view(
      await b
        .put(`/admin/products/${product.id}/images`, {
          version: product.version,
          images: [
            { mediaId: m2, alt: 'Side' },
            { id: first.id, alt: 'Front again' },
            { mediaId: m3, alt: 'Back' },
          ],
        })
        .expect(200),
    );
    expect(product.images.map((i) => [i.alt, i.position])).toEqual([
      ['Side', 0],
      ['Front again', 1],
      ['Back', 2],
    ]);
    expect(
      errorOf(
        await b.put(`/admin/products/${product.id}/images`, {
          version: product.version,
          images: [{ id: product.images[0]!.id, alt: '' }],
        }),
      ),
    ).toEqual({ status: 422, code: 'VALIDATION_FAILED' });
    // A published product keeps at least one image.
    expect(
      errorOf(
        await b.put(`/admin/products/${product.id}/images`, {
          version: product.version,
          images: [],
        }),
      ),
    ).toEqual({ status: 422, code: 'PRODUCT_NOT_PUBLISHABLE' });
    // The variant shows "Back": removing it is refused.
    const back = product.images[2]!;
    product = view(
      await b
        .patch(`/admin/variants/${product.variants[0]!.id}`, {
          version: product.version,
          image: { productImageId: back.id },
        })
        .expect(200),
    );
    expect(product.variants[0]!.image?.url).toBe(back.url);
    expect(
      errorOf(
        await b.put(`/admin/products/${product.id}/images`, {
          version: product.version,
          images: [{ id: product.images[0]!.id, alt: 'Side' }],
        }),
      ),
    ).toEqual({ status: 422, code: 'VALIDATION_FAILED' });
    // An image of another product cannot be picked for a variant.
    const otherProduct = await liveProduct(b);
    expect(
      errorOf(
        await b.patch(`/admin/variants/${product.variants[0]!.id}`, {
          version: product.version,
          image: { productImageId: otherProduct.images[0]!.id },
        }),
      ),
    ).toEqual({ status: 422, code: 'VALIDATION_FAILED' });
    // A removed upload starts its grace period (detached), the kept ones stay attached.
    product = view(
      await b
        .put(`/admin/products/${product.id}/images`, {
          version: product.version,
          images: [
            { id: product.images[2]!.id, alt: 'Back' },
            { id: product.images[0]!.id, alt: 'Side' },
          ],
        })
        .expect(200),
    );
    const media = await prisma.media.findMany({ where: { id: { in: [m2, m3] } } });
    expect(media.every((m) => m.detachedAt === null)).toBe(true);
    expect(product.images.map((i) => i.alt)).toEqual(['Back', 'Side']);
  });
});

/* ─── Variants: default, delete ───────────────────────────────────────────── */

describe('variants', () => {
  it('default variant: first is default; delete moves it to the next by position; last variant of a published product → 409', async () => {
    const { b } = await admin('manager');
    let product = await liveProduct(b, { stock: [2, 2, 2] });
    const [v0, v1, v2] = product.variants;
    expect(product.variants.map((v) => v.isDefault)).toEqual([true, false, false]);

    // Explicit default switch: exactly one default.
    product = view(
      await b
        .patch(`/admin/variants/${v2!.id}`, { version: product.version, isDefault: true })
        .expect(200),
    );
    expect(product.variants.map((v) => v.isDefault)).toEqual([false, false, true]);

    // Deleting the default: the next live variant (position, then id) takes over.
    await b.del(`/admin/variants/${v2!.id}?version=${product.version}`).expect(204);
    product = view(await b.get(`/admin/products/${product.id}`).expect(200));
    expect(product.variants.map((v) => [v.id, v.isDefault])).toEqual([
      [v0!.id, true],
      [v1!.id, false],
    ]);
    // Deleting a non-default keeps the default.
    await b.del(`/admin/variants/${v1!.id}?version=${product.version}`).expect(204);
    product = view(await b.get(`/admin/products/${product.id}`).expect(200));
    expect(product.variants.map((v) => [v.id, v.isDefault])).toEqual([[v0!.id, true]]);
    expect(errorOf(await b.del(`/admin/variants/${v0!.id}?version=${product.version}`))).toEqual({
      status: 409,
      code: 'LAST_VARIANT',
    });
    // The public page shows the default.
    const anon = await browser(app);
    const pub = (await anon.get(`/products/${product.slug}`).expect(200)).body as {
      variants: Array<{ id: string; isDefault: boolean }>;
    };
    expect(pub.variants.map((v) => [v.id, v.isDefault])).toEqual([[v0!.id, true]]);
    // A draft may lose its last variant.
    product = view(
      await b.post(`/admin/products/${product.id}/unpublish`, { version: product.version }),
    );
    await b.del(`/admin/variants/${v0!.id}?version=${product.version}`).expect(204);
    product = view(await b.get(`/admin/products/${product.id}`).expect(200));
    expect(product.variants).toEqual([]);
    expect(product.listingPrice).toBeNull();
    expect(product.inStock).toBe(false);
  });

  it('a deleted variant: in a cart → CART_CHANGED; its pending order stays; cancel returns the stock, ledger matches', async () => {
    const { b } = await admin('manager');
    let product = await liveProduct(b, { stock: [5, 5] });
    const [keep, gone] = product.variants;
    const c = await customer();
    const order = created(await place(c, gone!.id, 2).expect(201));
    await b.del(`/admin/variants/${gone!.id}?version=${product.version}`).expect(204);
    product = view(await b.get(`/admin/products/${product.id}`).expect(200));
    expect(product.variants.map((v) => v.id)).toEqual([keep!.id]);

    // Cart / new order: unavailable.
    const again = await place(c, gone!.id, 1);
    expect(errorOf(again)).toEqual({ status: 409, code: 'CART_CHANGED' });
    // The pending order still shows it.
    const detail = (await c.b.get(`/me/orders/${order.orderNumber}`).expect(200)).body as Order;
    expect(detail.items.map((i) => [i.variantId, i.quantity, i.sku])).toEqual([
      [gone!.id, 2, gone!.sku],
    ]);
    // Cancel: the stock goes back to the deleted variant, the ledger sums up.
    await c.b.post(`/me/orders/${order.orderNumber}/cancel`).expect(200);
    expect(await stockOf(gone!.id)).toBe(5);
    expect(await ledgerSum(gone!.id)).toBe(5);
  });
});

/* ─── Admin list and detail ───────────────────────────────────────────────── */

describe('admin list and detail', () => {
  it('Paginated<T>, filters (q by name / exact SKU, status, category subtree, tag, stock), sort; pending quantities shown', async () => {
    const { b } = await admin('manager');
    const low = await liveProduct(b, { stock: 1, price: 30_000 });
    const high = await liveProduct(b, { stock: 40, price: 90_000 });
    const draft = await liveProduct(b, { stock: 40, publish: false });
    const list = async (query: string) =>
      (await b.get(`/admin/products?${query}`).expect(200)).body as Paginated<AdminProductListItem>;

    const page = await list('pageSize=2&sort=newest');
    expect(Object.keys(page).sort()).toEqual(['items', 'page', 'pageSize', 'total']);
    expect(page).toMatchObject({ page: 1, pageSize: 2 });
    expect(page.items).toHaveLength(2);
    expect(page.total).toBeGreaterThan(3);

    const bySku = await list(`q=${encodeURIComponent(high.variants[0]!.sku.toLowerCase())}`);
    expect(bySku.items.map((i) => i.id)).toEqual([high.id]);
    const byName = await list(`q=${encodeURIComponent(low.name.toUpperCase())}`);
    expect(byName.items.map((i) => i.id)).toEqual([low.id]);
    expect((await list('status=draft&tag=zz-toy')).items.map((i) => i.id)).toContain(draft.id);
    expect((await list('status=draft&tag=zz-toy')).items.every((i) => i.status === 'draft')).toBe(
      true,
    );
    const dogRoot = await prisma.category.findUniqueOrThrow({ where: { path: 'dog' } });
    const sub = await list(`categoryId=${dogRoot.id}&tag=zz-toy&pageSize=100`);
    expect(sub.items.map((i) => i.id)).toEqual(expect.arrayContaining([low.id, high.id]));
    const lowList = await list('lowStock=true&tag=zz-toy&pageSize=100');
    expect(lowList.items.map((i) => i.id)).toContain(low.id);
    expect(lowList.items.map((i) => i.id)).not.toContain(high.id);
    expect(lowList.items.find((i) => i.id === low.id)).toMatchObject({
      lowStock: true,
      totalStock: 1,
      variantCount: 1,
      inStock: true,
    });
    const sorted = await list('tag=zz-toy&status=active&sort=price_asc&pageSize=100');
    const prices = sorted.items.map((i) => i.listingPrice!);
    expect(prices).toEqual([...prices].sort((x, y) => x - y));
    expect(errorOf(await b.get('/admin/products?sort=random'))).toEqual({
      status: 422,
      code: 'VALIDATION_FAILED',
    });

    // Note e: stock is net of pending orders, the held quantities are shown next to it.
    const c = await customer();
    await place(c, high.variants[0]!.id, 3).expect(201);
    const detail = view(await b.get(`/admin/products/${high.id}`).expect(200));
    expect(detail.variants[0]).toMatchObject({
      stock: 37,
      held: { pendingOrders: 3, unpaidOnline: 0 },
      lowStockThreshold: null,
      lowStock: false,
    });
    // Movements list.
    const moves = (await b.get(`/admin/variants/${high.variants[0]!.id}/movements`).expect(200))
      .body as Paginated<{ reason: string; delta: number; stockAfter: number }>;
    expect(moves.items.map((m) => [m.reason, m.delta, m.stockAfter])).toEqual([
      ['order_placed', -3, 37],
      ['restock', 40, 40],
    ]);
  });
});

/* ─── Stock adjustments ───────────────────────────────────────────────────── */

describe('stock adjustments', () => {
  it('rules: never below 0, expectedStock, note required, reasons; ledger + audit; product version untouched', async () => {
    const { b, id } = await admin('manager');
    const product = await liveProduct(b, { stock: 4 });
    const variantId = product.variants[0]!.id;
    const adjust = (body: object) =>
      b.post(`/admin/variants/${variantId}/stock-adjustments`, {
        reason: 'correction',
        note: 'Counted the shelf',
        ...body,
      });
    const tooMuch = await adjust({ delta: -5 });
    expect(errorOf(tooMuch)).toEqual({ status: 409, code: 'INSUFFICIENT_STOCK' });
    expect(tooMuch.body.details).toEqual({ currentStock: 4 });
    const stale = await adjust({ delta: 2, expectedStock: 3 });
    expect(errorOf(stale)).toEqual({ status: 409, code: 'STOCK_CHANGED' });
    expect(stale.body.details).toEqual({ currentStock: 4 });
    for (const body of [
      { delta: 0 },
      { delta: 1.5 },
      { delta: 1, note: '' },
      { delta: 1, reason: 'order_placed' },
      { delta: 1, reason: 'stolen' },
      { delta: 1, stock: 9 },
    ]) {
      expect(errorOf(await adjust(body))).toEqual({ status: 422, code: 'VALIDATION_FAILED' });
    }
    expect(await stockOf(variantId)).toBe(4);
    expect(await prisma.inventoryMovement.count({ where: { variantId } })).toBe(1);

    const ok = await adjust({ delta: -4, reason: 'damaged', expectedStock: 4 }).expect(201);
    expect(ok.body).toMatchObject({ variantId, stock: 0 });
    await adjust({ delta: 6, reason: 'restock' }).expect(201);
    const moves = await prisma.inventoryMovement.findMany({
      where: { variantId },
      orderBy: { id: 'asc' },
    });
    expect(moves.map((m) => [m.reason, m.delta, m.stockAfter, m.adminUserId])).toEqual([
      ['restock', 4, 4, id],
      ['damaged', -4, 0, id],
      ['restock', 6, 6, id],
    ]);
    expect(
      await prisma.auditLog.count({
        where: { entityId: variantId, action: 'variant.stock_adjusted' },
      }),
    ).toBe(2);
    const row = await prisma.product.findUniqueOrThrow({ where: { id: product.id } });
    expect(row.version).toBe(product.version);
    expect(row.inStock).toBe(true);
  });

  it('20 adjustments + 20 orders in parallel: stock = start + Σadjust − Σordered, never negative, ledger chain intact', async () => {
    const { b } = await admin('manager');
    const product = await liveProduct(b, { stock: 5 });
    const variantId = product.variants[0]!.id;
    const customers = await Promise.all(Array.from({ length: 4 }, () => customer()));
    const deltas = Array.from({ length: 20 }, (_, i) => (i % 2 ? 1 : -2));
    const results = await Promise.all([
      ...deltas.map((delta) =>
        b.post(`/admin/variants/${variantId}/stock-adjustments`, {
          delta,
          reason: delta > 0 ? 'restock' : 'damaged',
          note: 'parallel',
        }),
      ),
      ...Array.from({ length: 20 }, (_, i) => place(customers[i % 4]!, variantId, 1)),
    ]);
    const adjusts = results.slice(0, 20);
    const orders = results.slice(20);
    report('20 adjust + 20 orders', { adjust: tally(adjusts), orders: tally(orders) });
    expect(adjusts.every((r) => r.status === 201 || errorOf(r).code === 'INSUFFICIENT_STOCK')).toBe(
      true,
    );
    expect(orders.every((r) => r.status === 201 || errorOf(r).code === 'CART_CHANGED')).toBe(true);
    const applied = adjusts.reduce((sum, r, i) => (r.status === 201 ? sum + deltas[i]! : sum), 0);
    const ordered = orders.filter((r) => r.status === 201).length;
    const final = await stockOf(variantId);
    expect(final).toBe(5 + applied - ordered);
    expect(final).toBeGreaterThanOrEqual(0);
    expect(await ledgerSum(variantId)).toBe(final);

    // Every ledger row continues from the previous one: a path through all of them exists.
    const moves = await prisma.inventoryMovement.findMany({ where: { variantId } });
    expect(moves.every((m) => m.stockAfter >= 0)).toBe(true);
    const chain = (current: number, left: typeof moves): boolean =>
      left.length === 0 ||
      left.some(
        (m, i) =>
          m.stockAfter - m.delta === current &&
          chain(m.stockAfter, [...left.slice(0, i), ...left.slice(i + 1)]),
      );
    expect(chain(0, moves)).toBe(true);
  });

  it('the last unit: adjust(−1) vs an order, ×5: exactly one wins every time, never oversold', async () => {
    const { b } = await admin('manager');
    const product = await liveProduct(b, { stock: 1 });
    const variantId = product.variants[0]!.id;
    const c = await customer();
    const outcomes: Array<Record<string, number>> = [];
    for (let round = 0; round < 5; round++) {
      if (round > 0) {
        await b
          .post(`/admin/variants/${variantId}/stock-adjustments`, {
            delta: 1,
            reason: 'restock',
            note: 'next round',
            expectedStock: 0,
          })
          .expect(201);
      }
      const [adjust, order] = await Promise.all([
        b.post(`/admin/variants/${variantId}/stock-adjustments`, {
          delta: -1,
          reason: 'lost',
          note: 'race',
        }),
        place(c, variantId, 1),
      ]);
      outcomes.push(tally([adjust, order]));
      expect([adjust.status === 201, order.status === 201].filter(Boolean)).toHaveLength(1);
      if (adjust.status !== 201) expect(errorOf(adjust).code).toBe('INSUFFICIENT_STOCK');
      if (order.status !== 201) expect(errorOf(order).code).toBe('CART_CHANGED');
      expect(await stockOf(variantId)).toBe(0);
    }
    report('last unit adjust vs order ×5', outcomes);
    expect(await ledgerSum(variantId)).toBe(0);
  });

  it('in_stock flips: last-unit order → 1 outbox row; cancel → 1 more; no flip → 0; adjustment flip → 1', async () => {
    const { b } = await admin('manager');
    const product = await liveProduct(b, { stock: 1 });
    const variantId = product.variants[0]!.id;
    const c = await customer();
    await prisma.revalidationOutbox.deleteMany();

    const order = created(await place(c, variantId, 1).expect(201));
    expect(await productRows(product.slug)).toHaveLength(1);
    expect((await productRows(product.slug))[0]!.tags).toEqual(
      expect.arrayContaining(['products', `product:${product.slug}`]),
    );
    expect((await prisma.product.findUniqueOrThrow({ where: { id: product.id } })).inStock).toBe(
      false,
    );
    await c.b.post(`/me/orders/${order.orderNumber}/cancel`).expect(200);
    expect(await productRows(product.slug)).toHaveLength(2);

    // No flip (5 → 4 → 3 and cancel back): nothing.
    await prisma.revalidationOutbox.deleteMany();
    await b
      .post(`/admin/variants/${variantId}/stock-adjustments`, {
        delta: 4,
        reason: 'restock',
        note: 'more',
      })
      .expect(201);
    expect(await productRows(product.slug)).toHaveLength(0);
    const two = created(await place(c, variantId, 2).expect(201));
    await c.b.post(`/me/orders/${two.orderNumber}/cancel`).expect(200);
    expect(await prisma.revalidationOutbox.count()).toBe(0);

    // An adjustment to 0 flips.
    await b
      .post(`/admin/variants/${variantId}/stock-adjustments`, {
        delta: -5,
        reason: 'damaged',
        note: 'flood',
      })
      .expect(201);
    expect(await productRows(product.slug)).toHaveLength(1);
  });
});

/* ─── Races with orders ───────────────────────────────────────────────────── */

describe('admin changes racing orders', () => {
  it('price change vs orders in parallel: every order has the old or the new price, never a mix; a stale expectedTotal → CART_CHANGED', async () => {
    const { b } = await admin('manager');
    const product = await liveProduct(b, { stock: [500, 500], price: 50_000 });
    const [v0, v1] = product.variants;
    const customers = await Promise.all(Array.from({ length: 4 }, () => customer()));
    const items = [
      { variantId: v0!.id, quantity: 2 },
      { variantId: v1!.id, quantity: 1 },
    ];
    const orderCall = (i: number) =>
      customers[i % 4]!.b.post('/orders', orderBody(customers[i % 4]!.phone, items)).set(
        'Idempotency-Key',
        randomUUID(),
      );
    let version = product.version;
    const outcomes: Record<string, number> = {};
    const seenPrices = new Set<number>();
    // The price change starts 0–200 ms after the orders, so it lands before, between and after.
    for (const [round, delay] of [0, 25, 50, 100, 200, 0, 25, 50].entries()) {
      const price = round % 2 ? 50_000 : 60_000;
      const [patch, ...orders] = await Promise.all([
        sleep(delay).then(() => b.patch(`/admin/variants/${v0!.id}`, { version, price })),
        ...Array.from({ length: 6 }, (_, i) => orderCall(i)),
      ]);
      expect(patch.status).toBe(200);
      version = view(patch).version;
      for (const [k, n] of Object.entries(tally(orders))) outcomes[k] = (outcomes[k] ?? 0) + n;
      expect(orders.every((r) => r.status === 201 || errorOf(r).code === 'CART_CHANGED')).toBe(
        true,
      );
      for (const r of orders.filter((r) => r.status === 201)) {
        const order = created(r);
        const line = order.items.find((i) => i.variantId === v0!.id)!;
        expect([50_000, 60_000]).toContain(line.unitPrice);
        seenPrices.add(line.unitPrice);
        expect(order.items.find((i) => i.variantId === v1!.id)!.unitPrice).toBe(50_000);
        expect(order.items.every((i) => i.lineTotal === i.unitPrice * i.quantity)).toBe(true);
        expect(order.subtotal).toBe(order.items.reduce((sum, i) => sum + i.lineTotal, 0));
        expect(order.total).toBe(order.subtotal - order.discount + order.shippingFee);
        // The stored snapshot is what the customer is charged.
        const stored = await prisma.orderItem.findMany({ where: { orderId: order.id } });
        expect(stored.map((row) => row.unitPrice).sort()).toEqual(
          order.items.map((i) => i.unitPrice).sort(),
        );
      }
    }
    report('price change vs 6 orders ×8 rounds', { outcomes, prices: [...seenPrices] });
    expect(outcomes['201']).toBeGreaterThan(0);
    const placed = await prisma.orderItem.aggregate({
      where: { variantId: v0!.id },
      _sum: { quantity: true },
    });
    expect(await stockOf(v0!.id)).toBe(500 - (placed._sum.quantity ?? 0));

    // The customer saw the old total; a price went up meanwhile → CART_CHANGED.
    const c = customers[0]!;
    const quote = (await c.b.post('/cart/quote', { items }).expect(200)).body as {
      total: number;
    };
    const current = view(await b.get(`/admin/products/${product.id}`).expect(200));
    await b
      .patch(`/admin/variants/${v1!.id}`, { version: current.version, price: 55_000 })
      .expect(200);
    const stale = await c.b
      .post('/orders', { ...orderBody(c.phone, items), expectedTotal: quote.total })
      .set('Idempotency-Key', randomUUID());
    expect(errorOf(stale)).toEqual({ status: 409, code: 'CART_CHANGED' });
  });

  it('archive vs orders in parallel: no deadlock, no 500; orders after it get CART_CHANGED; cancelling returns the stock', async () => {
    const { b } = await admin('manager');
    const customers = await Promise.all(Array.from({ length: 4 }, () => customer()));
    const outcomes: Record<string, number> = {};
    for (const delay of [0, 30, 60, 120, 250]) {
      const product = await liveProduct(b, { stock: 50 });
      const variantId = product.variants[0]!.id;
      const [archive, ...orders] = await Promise.all([
        sleep(delay).then(() =>
          b.post(`/admin/products/${product.id}/archive`, { version: product.version }),
        ),
        ...Array.from({ length: 8 }, (_, i) => place(customers[i % 4]!, variantId, 2)),
      ]);
      expect(archive.status).toBe(200);
      for (const [k, n] of Object.entries(tally(orders))) outcomes[k] = (outcomes[k] ?? 0) + n;
      expect(orders.every((r) => r.status === 201 || errorOf(r).code === 'CART_CHANGED')).toBe(
        true,
      );
      const placed = orders.filter((r) => r.status === 201).map(created);
      expect(await stockOf(variantId)).toBe(50 - 2 * placed.length);
      // Hidden from the shop; a new order → CART_CHANGED.
      const anon = await browser(app);
      await anon.get(`/products/${product.slug}`).expect(404);
      expect(errorOf(await place(customers[0]!, variantId, 1))).toEqual({
        status: 409,
        code: 'CART_CHANGED',
      });
      // Old orders still show; cancel returns the stock to the archived product's variant.
      for (const order of placed) {
        const owner = customers.find((c) => c.phone === order.shippingAddress.phone)!;
        const detail = (await owner.b.get(`/me/orders/${order.orderNumber}`).expect(200))
          .body as Order;
        expect(detail.items[0]).toMatchObject({ productId: product.id, name: product.name });
        await owner.b.post(`/me/orders/${order.orderNumber}/cancel`).expect(200);
      }
      expect(await stockOf(variantId)).toBe(50);
      expect(await ledgerSum(variantId)).toBe(50);
    }
    report('archive vs 8 orders ×5 rounds', outcomes);
    expect(outcomes['201']).toBeGreaterThan(0);
  });

  it('category rename touching many products vs orders in parallel: no deadlock', async () => {
    const { b } = await admin('manager');
    const product = await liveProduct(b, { stock: 100 });
    const variantId = product.variants[0]!.id;
    // 300 more products in the same category.
    await prisma.$executeRaw`
      INSERT INTO products (slug, name, short_description, description, category_id, status,
        published_at, updated_at)
      SELECT 'zz-bulk-' || g, 'Zz Bulk ' || g, 'x', 'x', ${categoryId}::uuid, 'active', now(), now()
      FROM generate_series(1, 300) g`;
    const customers = await Promise.all(Array.from({ length: 4 }, () => customer()));
    for (let round = 0; round < 3; round++) {
      const root = await prisma.category.findUniqueOrThrow({ where: { path: 'dog' } });
      const results = await Promise.all([
        ...Array.from({ length: 5 }, (_, i) => place(customers[i % 4]!, variantId, 1)),
        b.patch(`/admin/categories/${root.id}`, {
          version: root.version,
          name: `Dog ${round}`,
        }),
        ...Array.from({ length: 5 }, (_, i) => place(customers[(i + 2) % 4]!, variantId, 1)),
      ]);
      report(`category rename vs 10 orders, round ${round}`, tally(results));
      expect(tally(results)).toEqual({ '200': 1, '201': 10 });
    }
    expect(await stockOf(variantId)).toBe(70);
  });

  it('order aggregates do not bump the product version; an archived product order detail still works', async () => {
    const { b } = await admin('manager');
    const product = await liveProduct(b, { stock: 3 });
    const c = await customer();
    await place(c, product.variants[0]!.id, 3).expect(201);
    const row = await prisma.product.findUniqueOrThrow({ where: { id: product.id } });
    expect(row.version).toBe(product.version);
    expect(row.inStock).toBe(false);
    // The admin form loaded before the order still saves.
    await b
      .patch(`/admin/products/${product.id}`, { version: product.version, isFeatured: true })
      .expect(200);
  });
});

/* ─── Delete ──────────────────────────────────────────────────────────────── */

describe('delete', () => {
  it('soft delete only for draft/archived; slug stays reserved; hidden from the admin list', async () => {
    const { b } = await admin('manager');
    let product = await liveProduct(b);
    expect(
      errorOf(await b.del(`/admin/products/${product.id}?version=${product.version}`)),
    ).toEqual({ status: 409, code: 'CONFLICT' });
    product = view(
      await b
        .post(`/admin/products/${product.id}/archive`, { version: product.version })
        .expect(200),
    );
    await b.del(`/admin/products/${product.id}?version=${product.version}`).expect(204);
    await b.get(`/admin/products/${product.id}`).expect(404);
    const row = await prisma.product.findUniqueOrThrow({ where: { id: product.id } });
    expect(row.deletedAt).not.toBeNull();
    const again = await b.post('/admin/products', {
      name: 'Zz anything',
      slug: product.slug,
      shortDescription: 's',
      description: 'd',
      categoryId,
    });
    expect(errorOf(again)).toEqual({ status: 409, code: 'SLUG_TAKEN' });
  });
});
