import { randomUUID } from 'node:crypto';

import type { NestExpressApplication } from '@nestjs/platform-express';
import { Redis } from 'ioredis';
import type { Response } from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { seedDemo } from '../prisma/seed/demo.js';
import type { CartQuote, CreateOrderResponse } from '../src/contract/types/index.js';
import { createApp } from '../src/bootstrap.js';
import type { PrismaClient } from '../src/generated/prisma/client.js';
import { loggedInAdmin } from './helpers/admin.js';
import { type Browser, browser, newCustomer } from './helpers/customer.js';
import { createTestPrisma, truncateAll } from './helpers/db.js';
import { testEnv } from './helpers/test-env.js';

const START = Date.parse('2026-12-29T06:00:00.000Z');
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
let location: { divisionId: string; districtId: string; areaId: string };
let variantId: string;
let price: number;

const report = (name: string, value: unknown) => {
  if (process.env.ORDERS_REPORT) {
    process.stdout.write(`[commerce-admin] ${name}: ${JSON.stringify(value)}\n`);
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
  const orders = await prisma.setting.findUniqueOrThrow({ where: { key: 'orders' } });
  await prisma.setting.update({
    where: { key: 'orders' },
    data: { value: { ...(orders.value as object), maxPendingCodOrders: 20 } },
  });
  const area = await prisma.area.findFirstOrThrow({
    where: { shippingZone: 'inside_dhaka' },
    include: { district: true },
    orderBy: { name: 'asc' },
  });
  location = { divisionId: area.district.divisionId, districtId: area.districtId, areaId: area.id };
  const [v] = await prisma.$queryRaw<Array<{ id: string; price: number }>>`
    SELECT v.id, v.price FROM product_variants v JOIN products p ON p.id = v.product_id
    WHERE p.status = 'active' AND p.deleted_at IS NULL AND v.deleted_at IS NULL
      AND v.price BETWEEN 50000 AND 90000
    ORDER BY v.id LIMIT 1`;
  variantId = v!.id;
  price = v!.price;
  await prisma.productVariant.update({ where: { id: variantId }, data: { stock: 1_000_000 } });
}, 120_000);

beforeEach(async () => {
  await redis.flushdb();
  nowMs += 60 * 60_000;
});

afterAll(async () => {
  await app?.close();
  await redis?.quit();
  await prisma?.$disconnect();
});

/* ─── Helpers ─────────────────────────────────────────────────────────────── */

type Role = 'admin' | 'manager' | 'editor' | 'order_handler';
const admin = (role: Role) => loggedInAdmin(app, prisma, role, stepClock);
const errorOf = (res: Response) => ({
  status: res.status,
  code: (res.body as { code?: string } | undefined)?.code,
});
const fieldsOf = (res: Response) =>
  Object.keys(
    (res.body as { details?: { fieldErrors?: object } }).details?.fieldErrors ?? {},
  ).sort();
const tally = (responses: Response[]) => {
  const out: Record<string, number> = {};
  for (const r of responses) {
    const k = r.status < 300 ? String(r.status) : `${r.status} ${errorOf(r).code}`;
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let phoneCounter = 0;
const newPhone = () => `0181${String(++phoneCounter).padStart(7, '0')}`;
const address = (phone: string) => ({
  fullName: 'Nasrin Akter',
  phone,
  ...location,
  addressLine: 'House 9, Road 4',
});
function place(b: Browser, body: object) {
  return b.post('/orders', { captchaToken: 'test', ...body }).set('Idempotency-Key', randomUUID());
}
const codBody = (phone: string, extra: object = {}) => ({
  items: [{ variantId, quantity: 1 }],
  shippingAddress: address(phone),
  paymentMethod: 'cod',
  ...extra,
});
let codeCounter = 0;
const newCode = () => `T${Date.now().toString(36).toUpperCase()}${++codeCounter}`;
const couponBody = (extra: object = {}) => ({
  code: newCode(),
  description: 'Test coupon',
  type: 'fixed',
  value: 10_000,
  startsAt: new Date(nowMs - 86_400_000).toISOString(),
  ...extra,
});
async function newCoupon(b: Browser, extra: object = {}) {
  const res = await b.post('/admin/coupons', couponBody(extra));
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body as { id: string; code: string; version: number };
}
const couponRow = (id: string) => prisma.coupon.findUniqueOrThrow({ where: { id } });

/* ─── Coupons ─────────────────────────────────────────────────────────────── */

describe('coupons', () => {
  it('validation: percentage 1–100 with a cap, poisha whole taka, period, limits, unknown keys', async () => {
    const { b } = await admin('manager');
    const cases: Array<[object, string[]]> = [
      [{ type: 'percentage', value: 0, maxDiscount: 10_000 }, ['value']],
      [{ type: 'percentage', value: 101, maxDiscount: 10_000 }, ['value']],
      [{ type: 'percentage', value: 10 }, ['maxDiscount']],
      [{ type: 'fixed', value: 50 }, ['value']], // ৳0.50: taka typed as poisha?
      [{ type: 'fixed', value: 10_000, maxDiscount: 5_000 }, ['maxDiscount']],
      [{ type: 'free_shipping', value: 100 }, ['value']],
      [{ minOrderAmount: 1550 }, ['minOrderAmount']], // not whole taka
      [
        {
          startsAt: new Date(nowMs).toISOString(),
          endsAt: new Date(nowMs - 1000).toISOString(),
        },
        ['endsAt'],
      ],
      [{ usageLimit: 5, perCustomerLimit: 6 }, ['perCustomerLimit']],
      [{ code: 'a b' }, ['code']],
      [{ surprise: true }, ['surprise']],
    ];
    for (const [extra, fields] of cases) {
      const res = await b.post('/admin/coupons', couponBody(extra));
      expect(errorOf(res), JSON.stringify(extra)).toEqual({
        status: 422,
        code: 'VALIDATION_FAILED',
      });
      if (!('surprise' in extra)) expect(fieldsOf(res), JSON.stringify(extra)).toEqual(fields);
    }
    const taken = await b.post('/admin/coupons', couponBody({ code: 'flat100' }));
    expect(errorOf(taken)).toEqual({ status: 409, code: 'COUPON_CODE_TAKEN' });
    const ok = await newCoupon(b, {
      code: `pct-${newCode()}`,
      type: 'percentage',
      value: 15,
      maxDiscount: 20_000,
      usageLimit: 10,
      perCustomerLimit: 2,
    });
    expect(ok.code).toMatch(/^PCT-/);
    expect(
      await prisma.auditLog.count({ where: { entityId: ok.id, action: 'coupon.created' } }),
    ).toBe(1);
  });

  it('fixed discount above the subtotal: discount = subtotal, total never negative', async () => {
    const { b } = await admin('manager');
    const c = await newCoupon(b, { value: price + 50_000 });
    const quote = (
      await (
        await browser(app)
      )
        .post('/cart/quote', {
          items: [{ variantId, quantity: 1 }],
          couponCode: c.code,
          shippingZone: 'inside_dhaka',
        })
        .expect(200)
    ).body as CartQuote;
    expect(quote.discount).toBe(price);
    expect(quote.total).toBeGreaterThanOrEqual(0);
    expect(quote.total).toBe(quote.shippingFee ?? 0);
  });

  it('used coupon: code/type/value fixed, delete refused, limit never below used; claims do not bump the version', async () => {
    const { b } = await admin('manager');
    const flat = await prisma.coupon.findFirstOrThrow({ where: { code: 'FLAT100' } });
    const v = flat.version;
    for (const [body, code] of [
      [{ value: 20_000 }, 'COUPON_IN_USE'],
      [{ code: 'FLAT200' }, 'COUPON_IN_USE'],
      [{ type: 'free_shipping', value: 0 }, 'COUPON_IN_USE'],
    ] as const) {
      const res = await b.patch(`/admin/coupons/${flat.id}`, { version: v, ...body });
      expect(errorOf(res), JSON.stringify(body)).toEqual({ status: 409, code });
    }
    const low = await b.patch(`/admin/coupons/${flat.id}`, {
      version: v,
      usageLimit: flat.usedCount - 1,
    });
    expect(errorOf(low)).toEqual({ status: 422, code: 'VALIDATION_FAILED' });
    expect(fieldsOf(low)).toEqual(['usageLimit']);
    const del = await b.del(`/admin/coupons/${flat.id}?version=${v}`);
    expect(errorOf(del)).toEqual({ status: 409, code: 'COUPON_IN_USE' });
    const ok = await b
      .patch(`/admin/coupons/${flat.id}`, { version: v, description: 'Flat ৳100 off' })
      .expect(200);
    expect((ok.body as { version: number }).version).toBe(v + 1);
    const stale = await b.patch(`/admin/coupons/${flat.id}`, { version: v, description: 'x' });
    expect(errorOf(stale)).toEqual({ status: 409, code: 'VERSION_CONFLICT' });

    // An order using it bumps used_count, not the version the form holds.
    const c = await newCustomer(app, newPhone());
    await place(c.b, {
      ...codBody(c.phone, { couponCode: 'FLAT100' }),
      items: [{ variantId, quantity: 3 }], // FLAT100 needs ৳1,000
    }).expect(201);
    const after = await couponRow(flat.id);
    expect(after.usedCount).toBe(flat.usedCount + 1);
    expect(after.version).toBe(v + 1);

    // An unused coupon can be deleted; its code stays reserved.
    const fresh = await newCoupon(b);
    await b.del(`/admin/coupons/${fresh.id}?version=${fresh.version}`).expect(204);
    const again = await b.post('/admin/coupons', couponBody({ code: fresh.code }));
    expect(errorOf(again)).toEqual({ status: 409, code: 'COUPON_CODE_TAKEN' });
    expect(errorOf(await b.get(`/admin/coupons/${fresh.id}`))).toEqual({
      status: 404,
      code: 'COUPON_NOT_FOUND',
    });
  });

  it('lowering the usage limit vs 20 parallel orders: used_count never passes the limit (×3)', async () => {
    const { b } = await admin('manager');
    const rows: unknown[] = [];
    for (let round = 0; round < 3; round++) {
      const c = await newCoupon(b, { usageLimit: 20 });
      const customers = await Promise.all(
        Array.from({ length: 20 }, () => newCustomer(app, newPhone())),
      );
      const [orders, lowered] = await Promise.all([
        Promise.all(
          customers.map((cu, i) =>
            sleep(i * 5).then(() => place(cu.b, codBody(cu.phone, { couponCode: c.code }))),
          ),
        ),
        sleep([60, 250, 600][round]!).then(() =>
          b.patch(`/admin/coupons/${c.id}`, { version: c.version, usageLimit: 5 }),
        ),
      ]);
      const row = await couponRow(c.id);
      const placed = orders.filter((o) => o.status === 201).length;
      const redemptions = await prisma.couponRedemption.count({ where: { couponId: c.id } });
      expect(row.usedCount).toBe(placed);
      expect(redemptions).toBe(placed);
      expect(row.usedCount).toBeLessThanOrEqual(row.usageLimit!);
      if (lowered.status === 200) expect(row.usageLimit).toBe(5);
      else expect(errorOf(lowered)).toEqual({ status: 422, code: 'VALIDATION_FAILED' });
      expect(
        orders.every((o) => o.status === 201 || errorOf(o).code === 'COUPON_LIMIT_REACHED'),
      ).toBe(true);
      rows.push({ lowered: lowered.status, orders: tally(orders), used: row.usedCount });
    }
    report('limit vs orders', rows);
  });

  it('deactivate vs order in parallel: the order keeps the old rules or gets COUPON_INVALID, nothing in between (×8)', async () => {
    const { b } = await admin('manager');
    const outcomes: string[] = [];
    for (let round = 0; round < 8; round++) {
      const c = await newCoupon(b, { value: 10_000 });
      const cu = await newCustomer(app, newPhone());
      const delays = round % 2 ? [0, 25] : [25, 0];
      const [order, off] = await Promise.all([
        sleep(delays[0]!).then(() => place(cu.b, codBody(cu.phone, { couponCode: c.code }))),
        sleep(delays[1]!).then(() =>
          b.post(`/admin/coupons/${c.id}/deactivate`, { version: c.version }),
        ),
      ]);
      expect(off.status).toBe(200);
      const redemptions = await prisma.couponRedemption.findMany({ where: { couponId: c.id } });
      const row = await couponRow(c.id);
      if (order.status === 201) {
        const placed = (order.body as CreateOrderResponse).order;
        expect(placed.discount).toBe(10_000);
        expect(placed.couponCode).toBe(c.code);
        expect(redemptions).toHaveLength(1);
        expect(row.usedCount).toBe(1);
        outcomes.push('placed');
      } else {
        expect(errorOf(order)).toEqual({ status: 422, code: 'COUPON_INVALID' });
        expect(redemptions).toHaveLength(0);
        expect(row.usedCount).toBe(0);
        expect(await prisma.order.count({ where: { couponId: c.id } })).toBe(0);
        outcomes.push('invalid');
      }
    }
    report('deactivate vs order', outcomes);
  });
});

/* ─── Reviews ─────────────────────────────────────────────────────────────── */

describe('reviews', () => {
  async function product() {
    const p = await prisma.product.findFirstOrThrow({
      where: { status: 'active', deletedAt: null, reviews: { none: {} } },
      orderBy: { id: 'asc' },
    });
    return p;
  }
  async function pendingReviews(
    productId: string,
    ratings: number[],
    body = 'Good food, my cat likes it.',
  ) {
    const ids: string[] = [];
    for (const rating of ratings) {
      const r = await prisma.review.create({
        data: { productId, authorName: 'Rina K.', rating, body, status: 'pending' },
      });
      ids.push(r.id);
    }
    return ids;
  }
  async function aggregate(productId: string) {
    const p = await prisma.product.findUniqueOrThrow({ where: { id: productId } });
    const approved = await prisma.review.findMany({ where: { productId, status: 'approved' } });
    const avg = approved.length
      ? Math.round((approved.reduce((s, r) => s + r.rating, 0) / approved.length) * 10) / 10
      : 0;
    return { stored: [p.ratingCount, Number(p.ratingAverage)], expected: [approved.length, avg] };
  }

  it('approve + reject of one review in parallel → one wins, aggregate exact (×6)', async () => {
    const { b } = await admin('editor');
    const p = await product();
    const winners: string[] = [];
    for (let round = 0; round < 6; round++) {
      const [id] = await pendingReviews(p.id, [(round % 5) + 1]);
      const delays = round % 2 ? [0, 20] : [20, 0];
      const [approve, reject] = await Promise.all([
        sleep(delays[0]!).then(() => b.post(`/admin/reviews/${id}/approve`, { version: 1 })),
        sleep(delays[1]!).then(() =>
          b.post(`/admin/reviews/${id}/reject`, { version: 1, note: 'Spam' }),
        ),
      ]);
      expect([approve.status, reject.status].sort()).toEqual([200, 409]);
      const loser = approve.status === 409 ? approve : reject;
      expect(errorOf(loser).code).toBe('VERSION_CONFLICT');
      winners.push(approve.status === 200 ? 'approve' : 'reject');
      const a = await aggregate(p.id);
      expect(a.stored).toEqual(a.expected);
    }
    report('approve vs reject', winners);
    const outbox = await prisma.revalidationOutbox.findMany({
      where: { tags: { has: `reviews:${p.id}` } },
    });
    expect(outbox.length).toBeGreaterThan(0);
  });

  it('20 approvals of one product in parallel → rating_count/average exact; reject an approved one → back', async () => {
    const { b } = await admin('editor');
    const p = await product();
    const ratings = Array.from({ length: 20 }, (_, i) => (i % 5) + 1);
    const ids = await pendingReviews(p.id, ratings);
    const responses = await Promise.all(
      ids.map((id) => b.post(`/admin/reviews/${id}/approve`, { version: 1 })),
    );
    expect(tally(responses)).toEqual({ '200': 20 });
    let a = await aggregate(p.id);
    expect(a.stored).toEqual([20, 3]);
    expect(a.stored).toEqual(a.expected);
    await b.post(`/admin/reviews/${ids[4]!}/reject`, { version: 2, note: 'Off topic' }).expect(200);
    a = await aggregate(p.id);
    expect(a.stored).toEqual(a.expected);
    expect(a.stored[0]).toBe(19);
    // The same status again: no change, no version bump.
    const same = await b.post(`/admin/reviews/${ids[4]!}/reject`, { version: 3 }).expect(200);
    expect((same.body as { version: number }).version).toBe(3);
  });

  it('archived / deleted products: reviews still moderated; text stays plain, unchanged', async () => {
    const { b } = await admin('editor');
    const p = await product();
    const body = '<script>alert(1)</script><img src=x onerror=alert(2)> Really good.';
    const [id] = await pendingReviews(p.id, [4], body);
    await prisma.product.update({ where: { id: p.id }, data: { status: 'archived' } });
    const res = await b.post(`/admin/reviews/${id}/approve`, { version: 1 }).expect(200);
    expect(res.body).toMatchObject({ status: 'approved', body, product: { live: false } });
    expect((await aggregate(p.id)).stored).toEqual([1, 4]);
    await prisma.product.update({
      where: { id: p.id },
      data: { status: 'active', deletedAt: new Date(nowMs) },
    });
    await b.post(`/admin/reviews/${id}/reject`, { version: 2 }).expect(200);
    expect((await aggregate(p.id)).stored).toEqual([0, 0]);
    await prisma.product.update({ where: { id: p.id }, data: { deletedAt: null } });
    const list = await b.get(`/admin/reviews?productId=${p.id}`).expect(200);
    expect((list.body as { items: Array<{ body: string }> }).items[0]!.body).toBe(body);
  });

  it('bulk: per-id results — good ones applied, stale and unknown ids reported, nothing rolled back', async () => {
    const { b } = await admin('editor');
    const p = await product();
    const ids = await pendingReviews(p.id, [5, 4, 3]);
    await prisma.review.update({ where: { id: ids[1]! }, data: { title: 'Edited' } }); // v2
    const unknown = randomUUID();
    const res = await b
      .post('/admin/reviews/bulk', {
        action: 'approve',
        items: [
          { id: ids[0], version: 1 },
          { id: ids[1], version: 1 },
          { id: unknown, version: 1 },
          { id: ids[2], version: 1 },
        ],
      })
      .expect(200);
    const body = res.body as {
      results: Array<{
        id: string;
        ok: boolean;
        error?: { code: string; currentVersion?: number };
      }>;
      succeeded: number;
      failed: number;
    };
    expect(body.results.map((r) => r.id)).toEqual([ids[0], ids[1], unknown, ids[2]]);
    expect(body.results.map((r) => r.ok)).toEqual([true, false, false, true]);
    expect(body.results[1]!.error).toMatchObject({ code: 'VERSION_CONFLICT', currentVersion: 2 });
    expect(body.results[2]!.error).toMatchObject({ code: 'REVIEW_NOT_FOUND' });
    expect({ succeeded: body.succeeded, failed: body.failed }).toEqual({ succeeded: 2, failed: 2 });
    expect((await aggregate(p.id)).stored).toEqual([2, 4]);
    const tooMany = await b.post('/admin/reviews/bulk', {
      action: 'reject',
      items: Array.from({ length: 51 }, () => ({ id: randomUUID(), version: 1 })),
    });
    expect(errorOf(tooMany)).toEqual({ status: 422, code: 'VALIDATION_FAILED' });
  });
});

/* ─── Settings ────────────────────────────────────────────────────────────── */

describe('settings', () => {
  const shippingOf = async () =>
    (await prisma.setting.findUniqueOrThrow({ where: { key: 'shipping' } })) as unknown as {
      value: { zones: { inside_dhaka: { fee: number } } } & Record<string, unknown>;
      version: number;
    };
  const withFee = (
    value: { zones: { inside_dhaka: object } } & Record<string, unknown>,
    fee: unknown,
  ) => ({
    ...value,
    zones: { ...value.zones, inside_dhaka: { ...value.zones.inside_dhaka, fee } },
  });

  it('bad values → 422 and nothing written; unknown key 422; stale 409; re-auth and permission', async () => {
    const { b, id: adminId } = await admin('admin');
    const list = await b.get('/admin/settings').expect(200);
    expect((list.body as Array<{ key: string }>).map((s) => s.key)).toEqual([
      'catalog',
      'orders',
      'returns',
      'shipping',
    ]);
    const before = await shippingOf();
    for (const fee of [-100, 60, '6000', 6050, 100_100]) {
      const res = await b.put('/admin/settings/shipping', {
        version: before.version,
        value: withFee(before.value, fee),
      });
      expect(errorOf(res), String(fee)).toEqual({ status: 422, code: 'VALIDATION_FAILED' });
      expect(fieldsOf(res)).toEqual(['value.zones.inside_dhaka.fee']);
    }
    const orders = (await prisma.setting.findUniqueOrThrow({ where: { key: 'orders' } })) as {
      value: Record<string, unknown>;
      version: number;
    };
    for (const [field, value] of [
      ['paymentExpiryMinutes', 0],
      ['maxPendingCodOrders', 'three'],
      ['maxPendingCodOrders', 1000],
      ['surprise', 1],
    ] as const) {
      const res = await b.put('/admin/settings/orders', {
        version: orders.version,
        value: { ...orders.value, [field]: value },
      });
      expect(errorOf(res), field).toEqual({ status: 422, code: 'VALIDATION_FAILED' });
    }
    const unknown = await b.put('/admin/settings/payments', { version: 1, value: {} });
    expect(errorOf(unknown)).toEqual({ status: 422, code: 'VALIDATION_FAILED' });
    expect(fieldsOf(unknown)).toEqual(['key']);
    expect(await shippingOf()).toMatchObject({ version: before.version, value: before.value });

    const stale = await b.put('/admin/settings/shipping', {
      version: before.version + 5,
      value: before.value,
    });
    expect(errorOf(stale)).toEqual({ status: 409, code: 'VERSION_CONFLICT' });
    const manager = await admin('manager');
    expect(
      errorOf(await manager.b.put('/admin/settings/shipping', { version: 1, value: before.value })),
    ).toEqual({ status: 403, code: 'FORBIDDEN' });
    await prisma.adminSession.updateMany({
      where: { adminUserId: adminId },
      data: { reauthAt: null },
    });
    const noReauth = await b.put('/admin/settings/shipping', {
      version: before.version,
      value: before.value,
    });
    expect(errorOf(noReauth)).toEqual({ status: 403, code: 'REAUTH_REQUIRED' });
  });

  it('a save applies to the very next request on every API instance (no server cache)', async () => {
    const { b } = await admin('admin');
    const second = await createApp(env, { clock });
    await second.init();
    try {
      const before = await shippingOf();
      const newFee = before.value.zones.inside_dhaka.fee + 1_000;
      await b
        .put('/admin/settings/shipping', {
          version: before.version,
          value: withFee(before.value, newFee),
        })
        .expect(200);
      for (const instance of [app, second]) {
        const q = (
          await (
            await browser(instance)
          )
            .post('/cart/quote', {
              items: [{ variantId, quantity: 1 }],
              shippingZone: 'inside_dhaka',
            })
            .expect(200)
        ).body as CartQuote;
        expect(q.shippingFee).toBe(newFee);
        const pub = (await (await browser(instance)).get('/settings/public').expect(200)).body as {
          shipping: { zones: { inside_dhaka: { charge: number } } };
        };
        expect(pub.shipping.zones.inside_dhaka.charge).toBe(newFee);
      }
      const audit = await prisma.auditLog.findFirstOrThrow({
        where: { action: 'settings.updated' },
        orderBy: { createdAt: 'desc' },
      });
      expect(audit.entityType).toBe('settings:shipping');
      expect(JSON.stringify(audit.after)).toContain(String(newFee));
      // Put it back.
      const now = await shippingOf();
      await b
        .put('/admin/settings/shipping', { version: now.version, value: before.value })
        .expect(200);
    } finally {
      await second.close();
    }
  });

  it('settings save vs orders in parallel: each order has the old or the new fee, never mixed; a stale expectedTotal → CART_CHANGED', async () => {
    const { b } = await admin('admin');
    const before = await shippingOf();
    const oldFee = before.value.zones.inside_dhaka.fee;
    const newFee = oldFee + 2_000;
    const customers = await Promise.all(
      Array.from({ length: 12 }, () => newCustomer(app, newPhone())),
    );
    const expectedTotal = price + oldFee;
    const [orders, saved] = await Promise.all([
      Promise.all(
        customers.map((c, i) =>
          sleep(i * 8).then(() => place(c.b, codBody(c.phone, i % 2 ? {} : { expectedTotal }))),
        ),
      ),
      sleep(40).then(() =>
        b.put('/admin/settings/shipping', {
          version: before.version,
          value: withFee(before.value, newFee),
        }),
      ),
    ]);
    expect(saved.status).toBe(200);
    const seen: string[] = [];
    for (const [i, res] of orders.entries()) {
      if (res.status === 201) {
        const o = (res.body as CreateOrderResponse).order;
        expect([oldFee, newFee]).toContain(o.shippingFee);
        expect(o.total).toBe(o.subtotal - o.discount + o.shippingFee);
        if (i % 2 === 0) expect(o.shippingFee).toBe(oldFee); // matched the old expectedTotal
        seen.push(o.shippingFee === oldFee ? 'old' : 'new');
      } else {
        expect(i % 2).toBe(0);
        expect(errorOf(res)).toEqual({ status: 409, code: 'CART_CHANGED' });
        expect((res.body as { details: { total: number } }).details.total).toBe(price + newFee);
        seen.push('cart_changed');
      }
    }
    report('settings vs orders', seen);
    const now = await shippingOf();
    await b
      .put('/admin/settings/shipping', { version: now.version, value: before.value })
      .expect(200);
  });
});

/* ─── Contact messages ────────────────────────────────────────────────────── */

describe('contact messages', () => {
  it('plain text as sent (no HTML handling), masked list, status flow with version and audit', async () => {
    const handler = await admin('order_handler');
    const guest = await browser(app);
    const message = '<script>steal()</script> <b>My order</b> did not arrive & I want "help".';
    const sent = await guest
      .post('/contact', {
        name: 'Karim Mia',
        phone: '01911222333',
        email: 'karim@example.com',
        subject: 'order',
        message,
        captchaToken: 'test',
      })
      .expect(200);
    const ticket = (sent.body as { ticketId: string }).ticketId;
    const list = await handler.b.get(`/admin/contact-messages?q=${ticket}`).expect(200);
    const item = (list.body as { items: Array<Record<string, unknown>> }).items[0]!;
    expect(item).toMatchObject({ phone: '019•••••333', email: 'k•••@example.com', message });
    const id = item.id as string;
    const detail = (await handler.b.get(`/admin/contact-messages/${id}`).expect(200)).body as {
      message: string;
      phone: string;
      version: number;
    };
    expect(detail).toMatchObject({ message, phone: '01911222333', version: 1 });

    const resolved = await handler.b
      .patch(`/admin/contact-messages/${id}`, {
        version: 1,
        status: 'resolved',
        internalNote: 'Called the customer',
      })
      .expect(200);
    expect(resolved.body).toMatchObject({ status: 'resolved', version: 2 });
    expect((resolved.body as { resolvedAt: string | null }).resolvedAt).not.toBeNull();
    const stale = await handler.b.patch(`/admin/contact-messages/${id}`, {
      version: 1,
      status: 'spam',
    });
    expect(errorOf(stale)).toEqual({ status: 409, code: 'VERSION_CONFLICT' });
    const spam = await handler.b
      .patch(`/admin/contact-messages/${id}`, { version: 2, status: 'spam' })
      .expect(200);
    expect(spam.body).toMatchObject({ status: 'spam', resolvedAt: null });
    const audit = await prisma.auditLog.findMany({
      where: { entityId: id, action: 'contact_message.updated' },
    });
    expect(audit).toHaveLength(2);
    expect(JSON.stringify(audit)).not.toContain('01911222333');
    expect(JSON.stringify(audit)).not.toContain('karim@example.com');
  });
});

/* ─── Permission matrix ───────────────────────────────────────────────────── */

describe('permissions', () => {
  it('editor and order handler on the B5b-2 routes', async () => {
    const editor = await admin('editor');
    const handler = await admin('order_handler');
    const coupon = await prisma.coupon.findFirstOrThrow({ where: { code: 'FLAT100' } });
    const review = await prisma.review.findFirstOrThrow();
    const message = await prisma.contactMessage.findFirst();
    const routes: Array<[string, (b: Browser) => Promise<Response>, number, number]> = [
      // [name, call, editor, order_handler]
      ['GET coupons', (b) => b.get('/admin/coupons'), 403, 200],
      ['GET coupon', (b) => b.get(`/admin/coupons/${coupon.id}`), 403, 200],
      ['POST coupon', (b) => b.post('/admin/coupons', couponBody()), 403, 403],
      ['PATCH coupon', (b) => b.patch(`/admin/coupons/${coupon.id}`, { version: 1 }), 403, 403],
      [
        'deactivate',
        (b) => b.post(`/admin/coupons/${coupon.id}/deactivate`, { version: 1 }),
        403,
        403,
      ],
      ['DELETE coupon', (b) => b.del(`/admin/coupons/${coupon.id}?version=1`), 403, 403],
      ['GET reviews', (b) => b.get('/admin/reviews'), 200, 403],
      ['approve', (b) => b.post(`/admin/reviews/${review.id}/approve`, { version: 999 }), 409, 403],
      [
        'bulk',
        (b) =>
          b.post('/admin/reviews/bulk', {
            action: 'reject',
            items: [{ id: review.id, version: 999 }],
          }),
        200,
        403,
      ],
      ['GET settings', (b) => b.get('/admin/settings'), 403, 403],
      ['PUT settings', (b) => b.put('/admin/settings/orders', { version: 1, value: {} }), 403, 403],
      ['GET contact', (b) => b.get('/admin/contact-messages'), 403, 200],
      [
        'PATCH contact',
        (b) =>
          b.patch(`/admin/contact-messages/${message?.id ?? randomUUID()}`, {
            version: 999,
            status: 'open',
          }),
        403,
        message ? 409 : 404,
      ],
    ];
    const rows: unknown[] = [];
    for (const [name, call, forEditor, forHandler] of routes) {
      const e = await call(editor.b);
      const h = await call(handler.b);
      rows.push([name, e.status, h.status]);
      expect(e.status, `editor ${name}`).toBe(forEditor);
      expect(h.status, `order_handler ${name}`).toBe(forHandler);
      if (forEditor === 403) expect(errorOf(e).code).toBe('FORBIDDEN');
      if (forHandler === 403) expect(errorOf(h).code).toBe('FORBIDDEN');
    }
    report('permission matrix', rows);
  });
});
