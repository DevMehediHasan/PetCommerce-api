import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

import type { NestExpressApplication } from '@nestjs/platform-express';
import { Redis } from 'ioredis';
import type { Response } from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { seedDemo } from '../prisma/seed/demo.js';
import type {
  CartQuote,
  CreateOrderResponse,
  Order,
  OrderSummary,
  OrderTracking,
  Paginated,
} from '../src/contract/types/index.js';
import { createApp } from '../src/bootstrap.js';
import type { Prisma, PrismaClient } from '../src/generated/prisma/client.js';
import {
  fingerprintOf,
  IDEMPOTENCY_LOCK_SECONDS,
  IdempotencyService,
} from '../src/modules/orders/idempotency.service.js';
import { createOrderSchema } from '../src/modules/orders/order-create.service.js';
import { PaymentExpiryService, SWEEP_JOB } from '../src/modules/payments/payment-expiry.service.js';
import {
  PaymentReconciliationService,
  RECONCILE_JOB,
} from '../src/modules/payments/payment-reconciliation.service.js';
import { type Browser, browser, newCustomer } from './helpers/customer.js';
import { createTestPrisma, truncateAll } from './helpers/db.js';
import request from 'supertest';
import { TEST_OTP_CODE, testEnv } from './helpers/test-env.js';

const START = Date.parse('2026-12-21T06:00:00.000Z');
let nowMs = START;
const clock = { now: () => new Date(nowMs) };
const env = testEnv({ RATE_LIMIT_GLOBAL_PER_MINUTE: '100000' });

let prisma: PrismaClient;
let app: NestExpressApplication;
let redis: Redis;

let phoneCounter = 0;
const newPhone = () => `0171${String(++phoneCounter).padStart(7, '0')}`;

interface PoolVariant {
  id: string;
  productId: string;
  price: number;
}
let pool: PoolVariant[] = [];
let location: { divisionId: string; districtId: string; areaId: string };
let outsideLocation: { divisionId: string; districtId: string; areaId: string };

/** A fresh purchasable variant (each test owns its variants) with an exact stock. */
async function variant(stock: number): Promise<PoolVariant> {
  const next = pool.shift();
  if (!next) throw new Error('variant pool exhausted');
  await prisma.productVariant.update({ where: { id: next.id }, data: { stock } });
  return next;
}

const stockOf = async (id: string) =>
  (await prisma.productVariant.findUniqueOrThrow({ where: { id } })).stock;

const address = (phone: string, where = location) => ({
  fullName: 'Rahim Uddin',
  phone,
  ...where,
  addressLine: 'House 12, Road 5',
});

type Line = { variantId: string; quantity: number };
const orderBody = (phone: string, items: Line[], over: Record<string, unknown> = {}) => ({
  items,
  shippingAddress: address(phone),
  paymentMethod: 'cod',
  captchaToken: 'test',
  ...over,
});

function place(b: Browser, body: object, key: string | null = randomUUID()) {
  const call = b.post('/orders', body);
  return key === null ? call : call.set('Idempotency-Key', key);
}

const created = (res: Response) => res.body as CreateOrderResponse;
const errorCode = (res: Response) => (res.body as { code?: string }).code;

/** Phone verification token for a guest COD order. */
async function checkoutToken(b: Browser, phone: string): Promise<string> {
  await b.post('/otp/request', { phone, purpose: 'checkout' }).expect(200);
  const verified = await b
    .post('/otp/verify', { phone, purpose: 'checkout', code: TEST_OTP_CODE })
    .expect(200);
  return (verified.body as { verificationToken: string }).verificationToken;
}

const customer = () => newCustomer(app, newPhone());

const tally = (responses: Response[]) => {
  const out: Record<string, number> = {};
  for (const r of responses) {
    const k = r.status === 201 ? '201' : `${r.status} ${errorCode(r)}`;
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
};

/** Sets orders.maxPendingCodOrders (read on every order). */
async function setCodLimit(limit: number) {
  const row = await prisma.setting.findUniqueOrThrow({ where: { key: 'orders' } });
  await prisma.setting.update({
    where: { key: 'orders' },
    data: { value: { ...(row.value as object), maxPendingCodOrders: limit } },
  });
}

/** Prints a concurrency outcome when ORDERS_REPORT=1 (for the phase summary). */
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
  // seed:base default is 3; most tests place many COD orders per customer (the limit has its own test).
  const orders = await prisma.setting.findUniqueOrThrow({ where: { key: 'orders' } });
  expect((orders.value as { maxPendingCodOrders: number }).maxPendingCodOrders).toBe(3);
  await setCodLimit(20);

  const area = (zone: 'inside_dhaka' | 'outside_dhaka') =>
    prisma.area.findFirstOrThrow({
      where: { shippingZone: zone },
      include: { district: true },
      orderBy: { name: 'asc' },
    });
  const inside = await area('inside_dhaka');
  const outside = await area('outside_dhaka');
  location = {
    divisionId: inside.district.divisionId,
    districtId: inside.districtId,
    areaId: inside.id,
  };
  outsideLocation = {
    divisionId: outside.district.divisionId,
    districtId: outside.districtId,
    areaId: outside.id,
  };

  // Variants of live products priced ৳200–৳1,500 (so ≤ 10 units reach ৳2,000); every test takes its own (never shared).
  const candidates = await prisma.$queryRaw<PoolVariant[]>`
    SELECT v.id, v.product_id AS "productId", v.price
    FROM product_variants v JOIN products p ON p.id = v.product_id
    WHERE p.status = 'active' AND p.deleted_at IS NULL AND v.deleted_at IS NULL
      AND v.price BETWEEN 20000 AND 150000
    ORDER BY v.id`;
  await prisma.productVariant.updateMany({
    where: { id: { in: candidates.map((c) => c.id) } },
    data: { stock: 100 },
  });
  const b = await browser(app);
  const quote = (
    await b
      .post('/cart/quote', { items: candidates.map((c) => ({ variantId: c.id, quantity: 1 })) })
      .expect(200)
  ).body as CartQuote;
  const ok = new Set(quote.items.filter((i) => !i.issue).map((i) => i.variantId));
  pool = candidates.filter((c) => ok.has(c.id));
  expect(pool.length).toBeGreaterThan(60);
}, 120_000);

beforeEach(async () => {
  await redis.flushdb(); // rate-limit counters (sessions live in Postgres)
  nowMs = START;
});

afterAll(async () => {
  await app.close();
  await redis.quit();
  await prisma.$disconnect();
});

/* ─── Quote ─────────────────────────────────────────────────────────────── */

describe('POST /cart/quote', () => {
  it('prices on the server: zone fee, free-shipping threshold, coupons', async () => {
    const b = await browser(app);
    const v = await variant(50);
    const q1 = (
      await b
        .post('/cart/quote', {
          items: [{ variantId: v.id, quantity: 1 }],
          shippingZone: 'inside_dhaka',
        })
        .expect(200)
    ).body as CartQuote;
    expect(q1).toMatchObject({
      itemCount: 1,
      subtotal: v.price,
      discount: 0,
      shippingFee: 6000,
      total: v.price + 6000,
      coupon: null,
      couponError: null,
      freeShippingRemaining: 200_000 - v.price,
    });

    const noZone = (
      await b.post('/cart/quote', { items: [{ variantId: v.id, quantity: 1 }] }).expect(200)
    ).body as CartQuote;
    expect(noZone.shippingFee).toBeNull();
    expect(noZone.total).toBe(v.price);

    // Lowercase code works; WELCOME10 = 10% (max ৳200), min ৳500.
    const qty = Math.ceil(50_000 / v.price);
    const welcome = (
      await b
        .post('/cart/quote', {
          items: [{ variantId: v.id, quantity: qty }],
          couponCode: ' welcome10 ',
          shippingZone: 'outside_dhaka',
        })
        .expect(200)
    ).body as CartQuote;
    const subtotal = v.price * qty;
    const discount = Math.min(20_000, Math.floor((subtotal * 10 + 50) / 100));
    expect(welcome.coupon?.code).toBe('WELCOME10');
    expect(welcome.discount).toBe(discount);
    expect(welcome.couponError).toBeNull();

    const expired = (
      await b
        .post('/cart/quote', { items: [{ variantId: v.id, quantity: 1 }], couponCode: 'EXPIRED20' })
        .expect(200)
    ).body as CartQuote;
    expect(expired.coupon).toBeNull();
    expect(expired.couponError).toEqual({
      code: 'COUPON_EXPIRED',
      message: 'This coupon has expired.',
    });

    const unknown = (
      await b
        .post('/cart/quote', { items: [{ variantId: v.id, quantity: 1 }], couponCode: 'NOPE' })
        .expect(200)
    ).body as CartQuote;
    expect(unknown.couponError?.code).toBe('COUPON_INVALID');

    const missing = (
      await b
        .post('/cart/quote', {
          items: [
            { variantId: v.id, quantity: 1 },
            { variantId: randomUUID(), quantity: 1 },
          ],
        })
        .expect(200)
    ).body as CartQuote;
    expect(missing.unavailableVariantIds).toHaveLength(1);
    expect(missing.items).toHaveLength(1);
  });
});

/* ─── Create ────────────────────────────────────────────────────────────── */

describe('POST /orders', () => {
  it('needs an Idempotency-Key before anything else', async () => {
    const b = await browser(app);
    const res = await place(b, {}, null).expect(400);
    expect(res.body).toEqual({
      code: 'IDEMPOTENCY_KEY_REQUIRED',
      message: 'Missing Idempotency-Key header.',
    });
    const bad = await place(b, { items: [] }).expect(422);
    expect(errorCode(bad)).toBe('VALIDATION_FAILED');
  });

  it('guest COD needs a verified phone; the token works once', async () => {
    const b = await browser(app);
    const phone = newPhone();
    const v = await variant(20);
    const items = [{ variantId: v.id, quantity: 2 }];

    const noToken = await place(b, orderBody(phone, items)).expect(403);
    expect(noToken.body).toEqual({
      code: 'PHONE_NOT_VERIFIED',
      message: 'Please verify your phone number to continue.',
    });

    const token = await checkoutToken(b, phone);
    const res = await place(b, orderBody(phone, items, { phoneVerificationToken: token })).expect(
      201,
    );
    const { order, accessToken, payment } = created(res);
    expect(payment).toBeNull();
    expect(accessToken).toEqual(expect.any(String));
    expect(order).toMatchObject({
      status: 'pending',
      paymentMethod: 'cod',
      paymentStatus: 'unpaid',
      userId: null,
      subtotal: v.price * 2,
      discount: 0,
      shippingFee: 6000,
      total: v.price * 2 + 6000,
      paymentDueAt: null,
      statusHistory: [{ status: 'pending', at: new Date(START).toISOString() }],
    });
    expect(order.orderNumber).toMatch(/^PS-/);
    // Contract keys only (no staff/fraud fields).
    expect(Object.keys(order).sort()).toEqual(
      [
        'id',
        'orderNumber',
        'userId',
        'status',
        'paymentMethod',
        'paymentStatus',
        'items',
        'subtotal',
        'discount',
        'shippingFee',
        'total',
        'couponCode',
        'shippingAddress',
        'email',
        'customerNote',
        'courier',
        'statusHistory',
        'paymentDueAt',
        'createdAt',
        'updatedAt',
      ].sort(),
    );
    expect(order.shippingAddress).toMatchObject({ phone, areaId: location.areaId });
    expect(order.shippingAddress.areaName).toEqual(expect.any(String));
    expect(order.items[0]).toMatchObject({ variantId: v.id, quantity: 2, unitPrice: v.price });

    const row = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(row).toMatchObject({ phoneVerified: true, customerIp: expect.any(String) });
    expect(await stockOf(v.id)).toBe(18);
    const moves = await prisma.inventoryMovement.findMany({ where: { orderId: order.id } });
    expect(moves).toEqual([
      expect.objectContaining({
        variantId: v.id,
        delta: -2,
        stockAfter: 18,
        reason: 'order_placed',
      }),
    ]);

    // The OTP token was used up.
    const again = await place(b, orderBody(phone, items, { phoneVerificationToken: token }));
    expect(again.status).toBe(403);
  });

  it("a logged-in customer's own phone needs no OTP; other phones do", async () => {
    const { b, phone, userId } = await customer();
    const v = await variant(10);
    const items = [{ variantId: v.id, quantity: 1 }];
    const res = await place(b, orderBody(phone, items)).expect(201);
    expect(created(res).order.userId).toBe(userId);
    expect(await place(b, orderBody(newPhone(), items)).then((r) => r.status)).toBe(403);
  });

  it('online order: payment session, due time, no OTP', async () => {
    const b = await browser(app);
    const phone = newPhone();
    const v = await variant(10);
    const res = await place(
      b,
      orderBody(phone, [{ variantId: v.id, quantity: 1 }], {
        paymentMethod: 'bkash',
        shippingAddress: address(phone, outsideLocation),
      }),
    ).expect(201);
    const { order, payment } = created(res);
    expect(order).toMatchObject({
      paymentMethod: 'bkash',
      paymentStatus: 'pending',
      shippingFee: 12_000,
      paymentDueAt: new Date(START + 30 * 60_000).toISOString(),
    });
    expect(payment).toMatchObject({
      orderNumber: order.orderNumber,
      method: 'bkash',
      amount: order.total,
      expiresAt: new Date(START + 15 * 60_000).toISOString(),
    });
    expect(payment!.id).toMatch(/^pay_/);
    expect(payment!.redirectUrl).toBe(`/api/v1/payments/mock/${payment!.id}`);
    const row = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(row.phoneVerified).toBe(false);
  });

  it('rejects bad areas, unknown variants, too much quantity and a changed total', async () => {
    const { b, phone } = await customer();
    const v = await variant(3);
    const items = [{ variantId: v.id, quantity: 1 }];

    const area = await place(
      b,
      orderBody(phone, items, {
        shippingAddress: { ...address(phone), areaId: outsideLocation.areaId },
      }),
    ).expect(422);
    expect(area.body).toEqual({
      code: 'VALIDATION_FAILED',
      message: 'Please select a valid delivery area.',
      details: { fieldErrors: { areaId: ['Invalid area'] } },
    });

    const gone = randomUUID();
    const missing = await place(
      b,
      orderBody(phone, [...items, { variantId: gone, quantity: 1 }]),
    ).expect(409);
    expect(missing.body).toEqual({
      code: 'CART_CHANGED',
      message:
        'Some items are no longer available in the requested quantity. Please review your cart.',
      details: { variantIds: [gone] },
    });

    const tooMany = await place(b, orderBody(phone, [{ variantId: v.id, quantity: 4 }])).expect(
      409,
    );
    expect((tooMany.body as { details: { variantIds: string[] } }).details.variantIds).toEqual([
      v.id,
    ]);

    const total = v.price + 6000;
    const changed = await place(b, orderBody(phone, items, { expectedTotal: total - 1 })).expect(
      409,
    );
    expect(changed.body).toMatchObject({
      code: 'CART_CHANGED',
      details: { expectedTotal: total - 1, total },
    });
    await place(b, orderBody(phone, items, { expectedTotal: total })).expect(201);

    const coupon = await place(b, orderBody(phone, items, { couponCode: 'EXPIRED20' })).expect(422);
    expect(coupon.body).toEqual({ code: 'COUPON_EXPIRED', message: 'This coupon has expired.' });
    expect(await stockOf(v.id)).toBe(2);
  });

  it('coupon order: redemption row, used_count, discount snapshot', async () => {
    const { b, phone, userId } = await customer();
    const v = await variant(20);
    const qty = Math.ceil(100_000 / v.price);
    const before = await prisma.coupon.findUniqueOrThrow({ where: { code: 'FLAT100' } });
    const res = await place(
      b,
      orderBody(phone, [{ variantId: v.id, quantity: qty }], { couponCode: 'flat100' }),
    ).expect(201);
    const { order } = created(res);
    expect(order).toMatchObject({ couponCode: 'FLAT100', discount: 10_000 });
    expect(order.total).toBe(order.subtotal - 10_000 + order.shippingFee);
    const after = await prisma.coupon.findUniqueOrThrow({ where: { code: 'FLAT100' } });
    expect(after.usedCount).toBe(before.usedCount + 1);
    expect(await prisma.couponRedemption.findMany({ where: { orderId: order.id } })).toEqual([
      expect.objectContaining({ couponId: before.id, userId, phone, discountAmount: 10_000 }),
    ]);
  });

  it('free shipping: threshold and FREESHIP (shippingFee shown after the waiver)', async () => {
    const { b, phone } = await customer();
    const v = await variant(40);
    const qty = Math.ceil(200_000 / v.price);
    const res = await place(b, orderBody(phone, [{ variantId: v.id, quantity: qty }])).expect(201);
    expect(created(res).order).toMatchObject({ shippingFee: 0, total: v.price * qty });
    const row = await prisma.order.findUniqueOrThrow({ where: { id: created(res).order.id } });
    expect(row).toMatchObject({ shippingFee: 6000, shippingDiscount: 6000 });
  });

  it('source=cart removes the ordered quantities from the saved cart (COD)', async () => {
    const { b, phone } = await customer();
    const a = await variant(10);
    const c = await variant(10);
    await b
      .put('/me/cart', {
        lines: [
          { variantId: a.id, quantity: 3 },
          { variantId: c.id, quantity: 1 },
        ],
      })
      .expect(200);
    await place(b, orderBody(phone, [{ variantId: a.id, quantity: 2 }], { source: 'cart' })).expect(
      201,
    );
    expect((await b.get('/me/cart').expect(200)).body).toEqual([
      { variantId: a.id, quantity: 1 },
      { variantId: c.id, quantity: 1 },
    ]);
    // buy_now (default) leaves the cart alone.
    await place(b, orderBody(phone, [{ variantId: c.id, quantity: 1 }])).expect(201);
    expect((await b.get('/me/cart').expect(200)).body).toHaveLength(2);
    await place(b, orderBody(phone, [{ variantId: c.id, quantity: 1 }], { source: 'cart' })).expect(
      201,
    );
    expect((await b.get('/me/cart').expect(200)).body).toEqual([{ variantId: a.id, quantity: 1 }]);
  });

  it('idempotency: same key + body replays with a new token; other body → 422', async () => {
    const { b, phone } = await customer();
    const v = await variant(10);
    const key = randomUUID();
    const body = orderBody(phone, [{ variantId: v.id, quantity: 1 }]);
    const first = created(await place(b, body, key).expect(201));
    const second = created(await place(b, { ...body, captchaToken: 'other' }, key).expect(201));
    expect(second.order.id).toBe(first.order.id);
    expect(second.accessToken).not.toBe(first.accessToken);
    expect(await stockOf(v.id)).toBe(9);
    // Both tokens open the order.
    for (const token of [first.accessToken, second.accessToken]) {
      await b.post('/orders/access', { accessToken: token }).expect(200);
    }
    const reused = await place(b, { ...body, customerNote: 'changed' }, key).expect(422);
    expect(reused.body).toEqual({
      code: 'IDEMPOTENCY_KEY_REUSED',
      message: 'This checkout was already submitted with different details.',
    });
    // Keys are per customer: a guest using the same key gets its own order attempt.
    const guest = await browser(app);
    expect((await place(guest, body, key)).status).toBe(403); // guest COD → OTP needed
  });

  it('idempotency: an online replay mints a fresh payment session; a cancelled order starts over', async () => {
    const { b, phone } = await customer();
    const v = await variant(10);
    const key = randomUUID();
    const body = orderBody(phone, [{ variantId: v.id, quantity: 1 }], { paymentMethod: 'nagad' });
    const first = created(await place(b, body, key).expect(201));
    const second = created(await place(b, body, key).expect(201));
    expect(second.order.id).toBe(first.order.id);
    expect(second.payment!.id).not.toBe(first.payment!.id);
    const sessions = await prisma.payment.findMany({
      where: { orderId: first.order.id },
      orderBy: { createdAt: 'asc' },
    });
    expect(sessions.map((s) => s.status).sort()).toEqual(['cancelled', 'pending']);

    await b.post(`/me/orders/${first.order.orderNumber}/cancel`).expect(200);
    const third = created(await place(b, body, key).expect(201));
    expect(third.order.id).not.toBe(first.order.id);
  });
});

describe('phone verification token: one token, one order', () => {
  it('a business error releases the claim: the same token then places the order', async () => {
    const b = await browser(app);
    const phone = newPhone();
    const v = await variant(10);
    const token = await checkoutToken(b, phone);
    const items = [{ variantId: v.id, quantity: 1 }];
    // Fails before the transaction (changed total) …
    await place(
      b,
      orderBody(phone, items, { phoneVerificationToken: token, expectedTotal: 1 }),
    ).expect(409);
    // … and inside it (online order over the per-variant cap: rolled back).
    await place(
      b,
      orderBody(phone, [{ variantId: v.id, quantity: 6 }], {
        phoneVerificationToken: token,
        paymentMethod: 'bkash',
      }),
    ).expect(409);
    expect(await stockOf(v.id)).toBe(10);
    const key = randomUUID();
    const body = orderBody(phone, items, { phoneVerificationToken: token });
    const first = created(await place(b, body, key).expect(201));
    expect(
      (await prisma.order.findUniqueOrThrow({ where: { id: first.order.id } })).phoneVerified,
    ).toBe(true);
    // Replay needs no token again (it was used up): same order, new access token.
    const replay = created(await place(b, body, key).expect(201));
    expect(replay.order.id).toBe(first.order.id);
    expect(replay.accessToken).not.toBe(first.accessToken);
    // A new checkout with the used token is refused.
    expect((await place(b, body)).status).toBe(403);
    expect(await prisma.order.count({ where: { phone } })).toBe(1);
  });
});

describe('staff and fraud fields never reach customers', () => {
  it('no internal_note, customer_ip, user agent, cancelled reason in any customer response', async () => {
    const { b, phone } = await customer();
    const v = await variant(10);
    const key = randomUUID();
    const body = orderBody(phone, [{ variantId: v.id, quantity: 1 }]);
    const res = await place(b, body, key).set('User-Agent', 'UA-SECRET-123').expect(201);
    const { order, accessToken } = created(res);
    await prisma.order.update({
      where: { id: order.id },
      data: { internalNote: 'STAFF-ONLY-NOTE', customerIp: '203.0.113.77' },
    });
    const row = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(row.userAgent).toBe('UA-SECRET-123');
    const guest = await browser(app);
    const bodies = [
      res.body,
      (await place(b, body, key).expect(201)).body, // replay
      (await b.get('/me/orders').expect(200)).body,
      (await b.get(`/me/orders/${order.orderNumber}`).expect(200)).body,
      (await guest.post('/orders/access', { accessToken }).expect(200)).body,
      (await guest.post('/orders/track', { orderNumber: order.orderNumber, phone }).expect(200))
        .body,
      (await b.post(`/me/orders/${order.orderNumber}/cancel`).expect(200)).body,
    ];
    const forbidden = [
      'STAFF-ONLY-NOTE',
      '203.0.113.77',
      'UA-SECRET-123',
      'internalNote',
      'customerIp',
      'userAgent',
      'phoneVerified',
      'cancelledReason',
      'cancelled_by_customer',
    ];
    for (const json of bodies.map((x) => JSON.stringify(x))) {
      for (const word of forbidden) expect(json).not.toContain(word);
    }
    expect(
      (await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).cancelledReason,
    ).toBe('cancelled_by_customer');
  });
});

describe('migration 20261224090000_settings_max_pending_cod_orders', () => {
  it('adds maxPendingCodOrders = 3 to an existing orders row, never overwrites an admin value', async () => {
    const sql = readFileSync(
      'prisma/migrations/20261224090000_settings_max_pending_cod_orders/migration.sql',
      'utf8',
    );
    const row = await prisma.setting.findUniqueOrThrow({ where: { key: 'orders' } });
    const original = row.value as Prisma.JsonObject;
    try {
      const { maxPendingCodOrders: _drop, ...withoutKey } = original;
      await prisma.setting.update({ where: { key: 'orders' }, data: { value: withoutKey } });
      await prisma.$executeRawUnsafe(sql);
      const migrated = (await prisma.setting.findUniqueOrThrow({ where: { key: 'orders' } }))
        .value as Record<string, unknown>;
      expect(migrated).toEqual({ ...withoutKey, maxPendingCodOrders: 3 });

      await prisma.setting.update({
        where: { key: 'orders' },
        data: { value: { ...withoutKey, maxPendingCodOrders: 7 } },
      });
      await prisma.$executeRawUnsafe(sql);
      const kept = (await prisma.setting.findUniqueOrThrow({ where: { key: 'orders' } }))
        .value as Record<string, unknown>;
      expect(kept.maxPendingCodOrders).toBe(7);
    } finally {
      await prisma.setting.update({
        where: { key: 'orders' },
        data: { value: original },
      });
    }
  });
});

/* ─── Access, tracking ──────────────────────────────────────────────────── */

describe('access token and tracking', () => {
  it('access token: sliding 30 days from last use; unknown → generic 404', async () => {
    const { b, phone } = await customer();
    const v = await variant(5);
    const { order, accessToken } = created(
      await place(b, orderBody(phone, [{ variantId: v.id, quantity: 1 }])).expect(201),
    );
    const guest = await browser(app);
    const open = () => guest.post('/orders/access', { accessToken });
    expect(((await open().expect(200)).body as Order).id).toBe(order.id);
    nowMs = START + 29 * 86_400_000;
    await open().expect(200);
    nowMs = START + 58 * 86_400_000; // 29 days after the last use
    await open().expect(200);
    nowMs = START + 89 * 86_400_000; // 31 days after the last use
    const expired = await open().expect(404);
    expect(expired.body).toEqual({
      code: 'ORDER_NOT_FOUND',
      message: 'Order not found or the link has expired.',
    });
    await guest.post('/orders/access', { accessToken: 'nope' }).expect(404);
    await guest.post('/orders/access', {}).expect(404);
  });

  it('track: number + phone must both match; one answer for every miss; rate limited', async () => {
    const { b, phone } = await customer();
    const v = await variant(5);
    const { order } = created(
      await place(b, orderBody(phone, [{ variantId: v.id, quantity: 1 }])).expect(201),
    );
    const guest = await browser(app);
    const ok = (
      await guest
        .post('/orders/track', { orderNumber: order.orderNumber.toLowerCase(), phone })
        .expect(200)
    ).body as OrderTracking;
    expect(ok).toEqual({
      orderNumber: order.orderNumber,
      status: 'pending',
      paymentMethod: 'cod',
      paymentStatus: 'unpaid',
      itemCount: 1,
      total: order.total,
      courier: null,
      statusHistory: order.statusHistory,
      createdAt: order.createdAt,
    });
    const miss = {
      code: 'ORDER_NOT_FOUND',
      message: 'No order found with that order number and phone number.',
    };
    expect(
      (
        await guest
          .post('/orders/track', { orderNumber: order.orderNumber, phone: newPhone() })
          .expect(404)
      ).body,
    ).toEqual(miss);
    expect(
      (await guest.post('/orders/track', { orderNumber: 'PS-NOPE', phone }).expect(404)).body,
    ).toEqual(miss);
    // 10 per order number per hour (counted across IPs).
    for (let i = 0; i < 8; i++) {
      await guest.post('/orders/track', { orderNumber: order.orderNumber, phone: newPhone() });
    }
    const limited = await guest
      .post('/orders/track', { orderNumber: order.orderNumber, phone })
      .expect(429);
    expect(errorCode(limited)).toBe('RATE_LIMITED');
  });
});

/* ─── My orders ─────────────────────────────────────────────────────────── */

describe('/me/orders', () => {
  it('lists own orders (and guest orders with the same phone), newest first, paged', async () => {
    const { b, phone } = await customer();
    const v = await variant(20);
    const items = [{ variantId: v.id, quantity: 1 }];
    const numbers: string[] = [];
    for (let i = 0; i < 3; i++) {
      nowMs = START + i * 1000;
      numbers.push(created(await place(b, orderBody(phone, items)).expect(201)).order.orderNumber);
    }
    nowMs = START + 5000;
    const guest = await browser(app);
    const token = await checkoutToken(guest, phone);
    numbers.push(
      created(
        await place(guest, orderBody(phone, items, { phoneVerificationToken: token })).expect(201),
      ).order.orderNumber,
    );

    const all = (await b.get('/me/orders').expect(200)).body as Paginated<OrderSummary>;
    expect(all.total).toBe(4);
    expect(all.items.map((o) => o.orderNumber)).toEqual([...numbers].reverse());
    expect(all.items[0]).toMatchObject({ itemCount: 1, status: 'pending', paymentDueAt: null });

    const page = (await b.get('/me/orders?pageSize=3&page=9').expect(200))
      .body as Paginated<OrderSummary>;
    expect(page).toMatchObject({ page: 2, pageSize: 3, total: 4 });
    expect(page.items).toHaveLength(1);
    const filtered = (await b.get('/me/orders?status=delivered').expect(200))
      .body as Paginated<OrderSummary>;
    expect(filtered.total).toBe(0);
    const ignored = (await b.get('/me/orders?status=bogus').expect(200))
      .body as Paginated<OrderSummary>;
    expect(ignored.total).toBe(4);

    const detail = (await b.get(`/me/orders/${numbers[0]!.toLowerCase()}`).expect(200))
      .body as Order;
    expect(detail.orderNumber).toBe(numbers[0]);
  });

  it("IDOR: another customer's order is not found (read and cancel)", async () => {
    const owner = await customer();
    const other = await customer();
    const v = await variant(5);
    const { order } = created(
      await place(owner.b, orderBody(owner.phone, [{ variantId: v.id, quantity: 1 }])).expect(201),
    );
    const res = await other.b.get(`/me/orders/${order.orderNumber}`).expect(404);
    expect(res.body).toEqual({ code: 'ORDER_NOT_FOUND', message: 'Order not found.' });
    await other.b.post(`/me/orders/${order.orderNumber}/cancel`).expect(404);
    expect((await other.b.get('/me/orders').expect(200)).body).toMatchObject({ total: 0 });
    await (await browser(app)).get('/me/orders').expect(401);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe(
      'pending',
    );
  });

  it('cancel: stock and coupon come back, ledger + timeline written; twice → 409', async () => {
    const { b, phone } = await customer();
    const v = await variant(30);
    const qty = Math.ceil(100_000 / v.price);
    const coupon = await prisma.coupon.findUniqueOrThrow({ where: { code: 'FLAT100' } });
    const { order } = created(
      await place(
        b,
        orderBody(phone, [{ variantId: v.id, quantity: qty }], { couponCode: 'FLAT100' }),
      ).expect(201),
    );
    nowMs = START + 60_000;
    const cancelled = (await b.post(`/me/orders/${order.orderNumber}/cancel`).expect(200))
      .body as Order;
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.statusHistory.at(-1)).toEqual({
      status: 'cancelled',
      at: new Date(START + 60_000).toISOString(),
      note: 'Cancelled by customer',
    });
    expect(await stockOf(v.id)).toBe(30);
    expect((await prisma.coupon.findUniqueOrThrow({ where: { id: coupon.id } })).usedCount).toBe(
      coupon.usedCount,
    );
    expect(await prisma.couponRedemption.count({ where: { orderId: order.id } })).toBe(0);
    const moves = await prisma.inventoryMovement.findMany({
      where: { orderId: order.id },
      orderBy: { createdAt: 'asc' },
    });
    expect(moves.map((m) => [m.reason, m.delta, m.stockAfter])).toEqual([
      ['order_placed', -qty, 30 - qty],
      ['order_cancelled', qty, 30],
    ]);
    const again = await b.post(`/me/orders/${order.orderNumber}/cancel`).expect(409);
    expect(again.body).toEqual({
      code: 'ORDER_NOT_CANCELLABLE',
      message: 'This order can no longer be cancelled. Please contact us for help.',
    });
  });
});

/* ─── Expiry ────────────────────────────────────────────────────────────── */

describe('unpaid online order expiry', () => {
  it('expires after the due time + grace: cancelled, payment failed, stock + coupon back', async () => {
    const { b, phone } = await customer();
    const v = await variant(10);
    const qty = Math.ceil(100_000 / v.price);
    const coupon = await prisma.coupon.findUniqueOrThrow({ where: { code: 'FLAT100' } });
    const { order } = created(
      await place(
        b,
        orderBody(phone, [{ variantId: v.id, quantity: qty }], {
          paymentMethod: 'card',
          couponCode: 'FLAT100',
        }),
      ).expect(201),
    );
    const expiry = app.get(PaymentExpiryService);
    nowMs = START + 31 * 60_000; // past due, inside the grace period
    expect(await expiry.sweep()).toBe(0);
    nowMs = START + 33 * 60_000;
    // (also expires the earlier tests' unpaid online orders, all placed at START)
    expect(await expiry.sweep()).toBeGreaterThanOrEqual(1);
    expect(await expiry.sweep()).toBe(0);

    const after = (await b.get(`/me/orders/${order.orderNumber}`).expect(200)).body as Order;
    expect(after).toMatchObject({
      status: 'cancelled',
      paymentStatus: 'failed',
      paymentDueAt: null,
    });
    expect(after.statusHistory.at(-1)?.note).toBe('Payment not completed in time');
    expect(await stockOf(v.id)).toBe(10);
    expect((await prisma.coupon.findUniqueOrThrow({ where: { id: coupon.id } })).usedCount).toBe(
      coupon.usedCount,
    );
    const sessions = await prisma.payment.findMany({ where: { orderId: order.id } });
    expect(sessions.map((s) => s.status)).toEqual(['expired']);
    // A COD order is never expired.
    const cod = created(
      await place(b, orderBody(phone, [{ variantId: v.id, quantity: 1 }])).expect(201),
    ).order;
    nowMs = START + 10 * 86_400_000;
    await expiry.sweep();
    expect((await prisma.order.findUniqueOrThrow({ where: { id: cod.id } })).status).toBe(
      'pending',
    );
  });
});

describe('expiry sweep (the safety net when a delayed job is lost)', () => {
  it('/health/ready shows the last sweep and reconcile times; an old one does not make it unready', async () => {
    const server = app.getHttpServer();
    const none = await request(server).get('/health/ready').expect(200);
    expect(none.body).toEqual({
      status: 'ok',
      checks: { database: 'up', redis: 'up' },
      jobs: {},
      revalidation: { pending: 0, retrying: 0, dead: 0 },
      problems: { settings: [] },
    });
    nowMs = START + 5 * 60_000;
    await app.get(PaymentExpiryService).sweep();
    const fresh = await request(server).get('/health/ready').expect(200);
    expect(fresh.body).toMatchObject({
      status: 'ok',
      jobs: { [SWEEP_JOB]: { lastRunAt: new Date(START + 5 * 60_000).toISOString() } },
    });
    nowMs = START + 6 * 60_000;
    await app.get(PaymentReconciliationService).run();
    expect((await request(server).get('/health/ready').expect(200)).body.jobs).toEqual({
      [SWEEP_JOB]: { lastRunAt: new Date(START + 5 * 60_000).toISOString() },
      [RECONCILE_JOB]: { lastRunAt: new Date(START + 6 * 60_000).toISOString() },
    });
    await redis.hset('jobs:last-run', SWEEP_JOB, '2020-01-01T00:00:00.000Z');
    const stale = await request(server).get('/health/ready').expect(200);
    expect(stale.body).toMatchObject({
      status: 'ok',
      jobs: { [SWEEP_JOB]: { lastRunAt: '2020-01-01T00:00:00.000Z' } },
    });
  });

  it('expires overdue unpaid orders whose job never ran; paid and cancelled orders untouched', async () => {
    // Job workers are off in this suite (JOBS_ENABLED=false): no delayed job ever runs.
    const { b, phone } = await customer();
    const v = await variant(20);
    const online = () =>
      place(b, orderBody(phone, [{ variantId: v.id, quantity: 1 }], { paymentMethod: 'bkash' }));
    const overdue = created(await online().expect(201)).order;
    const paid = created(await online().expect(201)).order;
    await prisma.order.update({ where: { id: paid.id }, data: { paymentStatus: 'paid' } });
    const cancelled = created(await online().expect(201)).order;
    await b.post(`/me/orders/${cancelled.orderNumber}/cancel`).expect(200);
    const before = await prisma.order.findUniqueOrThrow({
      where: { id: cancelled.id },
      include: { statusEvents: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] } },
    });
    expect(await stockOf(v.id)).toBe(18);

    nowMs = START + 40 * 60_000;
    await app.get(PaymentExpiryService).sweep();
    const rows = await prisma.order.findMany({
      where: { id: { in: [overdue.id, paid.id, cancelled.id] } },
      include: { statusEvents: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] } },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get(overdue.id)).toMatchObject({
      status: 'cancelled',
      paymentStatus: 'failed',
      cancelledReason: 'payment_expired',
    });
    expect(byId.get(paid.id)).toMatchObject({ status: 'pending', paymentStatus: 'paid' });
    expect(byId.get(paid.id)!.statusEvents).toHaveLength(1);
    const after = byId.get(cancelled.id)!;
    expect(after).toMatchObject({
      status: 'cancelled',
      cancelledReason: 'cancelled_by_customer',
      updatedAt: before.updatedAt,
    });
    expect(after.statusEvents).toHaveLength(before.statusEvents.length);
    // overdue + cancelled returned (1 each); paid still holds its unit.
    expect(await stockOf(v.id)).toBe(19);
    expect(await prisma.inventoryMovement.count({ where: { orderId: paid.id } })).toBe(1);
  });
});

/* ─── Concurrency ───────────────────────────────────────────────────────── */

describe('concurrency', () => {
  it('last unit: 10 parallel orders → 1 created, 9 CART_CHANGED, stock 0, 1 movement', async () => {
    const { b, phone } = await customer();
    const v = await variant(1);
    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        place(b, orderBody(phone, [{ variantId: v.id, quantity: 1 }])),
      ),
    );
    expect(tally(responses)).toEqual({ '201': 1, '409 CART_CHANGED': 9 });
    expect(await stockOf(v.id)).toBe(0);
    expect(
      await prisma.inventoryMovement.count({ where: { variantId: v.id, orderId: { not: null } } }),
    ).toBe(1);
    const product = await prisma.product.findUniqueOrThrow({ where: { id: v.productId } });
    expect(product.inStock).toBe(
      (await prisma.productVariant.count({
        where: { productId: v.productId, deletedAt: null, stock: { gt: 0 } },
      })) > 0,
    );
  });

  it('coupon usage limit with 1 use left: 10 parallel → 1 created, 9 COUPON_LIMIT_REACHED', async () => {
    const coupon = await prisma.coupon.create({
      data: {
        code: 'RACE1',
        description: 'race',
        type: 'fixed',
        value: 1000,
        minOrderAmount: 0,
        usageLimit: 6,
        usedCount: 5,
        isActive: true,
        startsAt: new Date(START - 86_400_000),
      },
    });
    const { b, phone } = await customer();
    const v = await variant(100);
    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        place(b, orderBody(phone, [{ variantId: v.id, quantity: 1 }], { couponCode: 'RACE1' })),
      ),
    );
    expect(tally(responses)).toEqual({ '201': 1, '422 COUPON_LIMIT_REACHED': 9 });
    expect((await prisma.coupon.findUniqueOrThrow({ where: { id: coupon.id } })).usedCount).toBe(6);
    expect(await prisma.couponRedemption.count({ where: { couponId: coupon.id } })).toBe(1);
    expect(await stockOf(v.id)).toBe(99);
  });

  it('per-customer limit 1: 5 parallel by one customer → 1 created, 4 COUPON_ALREADY_USED', async () => {
    const coupon = await prisma.coupon.create({
      data: {
        code: 'ONCEEACH',
        description: 'once',
        type: 'fixed',
        value: 1000,
        minOrderAmount: 0,
        perCustomerLimit: 1,
        isActive: true,
        startsAt: new Date(START - 86_400_000),
      },
    });
    const { b, phone } = await customer();
    const v = await variant(100);
    const responses = await Promise.all(
      Array.from({ length: 5 }, () =>
        place(b, orderBody(phone, [{ variantId: v.id, quantity: 1 }], { couponCode: 'ONCEEACH' })),
      ),
    );
    expect(tally(responses)).toEqual({ '201': 1, '422 COUPON_ALREADY_USED': 4 });
    expect(await prisma.couponRedemption.count({ where: { couponId: coupon.id } })).toBe(1);
  });

  it('same Idempotency-Key ×10 in parallel → exactly 1 order', async () => {
    const { b, phone } = await customer();
    const v = await variant(100);
    const key = randomUUID();
    const body = orderBody(phone, [{ variantId: v.id, quantity: 1 }]);
    const responses = await Promise.all(Array.from({ length: 10 }, () => place(b, body, key)));
    const counts = tally(responses);
    expect(
      Object.keys(counts).every((k) => k === '201' || k === '409 IDEMPOTENCY_IN_PROGRESS'),
    ).toBe(true);
    const ids = new Set(responses.filter((r) => r.status === 201).map((r) => created(r).order.id));
    expect(ids.size).toBe(1);
    expect(await prisma.order.count({ where: { items: { some: { variantId: v.id } } } })).toBe(1);
    expect(await stockOf(v.id)).toBe(99);
    const retry = created(await place(b, body, key).expect(201));
    expect(ids.has(retry.order.id)).toBe(true);
  });

  it('hoarding: 5 parallel online orders from one phone → exactly 2 created', async () => {
    const b = await browser(app);
    const phone = newPhone();
    const v = await variant(100);
    const responses = await Promise.all(
      Array.from({ length: 5 }, () =>
        place(b, orderBody(phone, [{ variantId: v.id, quantity: 1 }], { paymentMethod: 'bkash' })),
      ),
    );
    expect(tally(responses)).toEqual({ '201': 2, '409 TOO_MANY_UNPAID_ORDERS': 3 });
    const rejected = responses.find((r) => r.status === 409)!;
    expect(rejected.body).toEqual({
      code: 'TOO_MANY_UNPAID_ORDERS',
      message:
        'You already have unpaid orders. Please pay for or cancel them before placing a new one.',
    });
    expect(await stockOf(v.id)).toBe(98);
    // COD is not limited by unpaid online orders.
    const token = await checkoutToken(b, phone);
    await place(
      b,
      orderBody(phone, [{ variantId: v.id, quantity: 1 }], { phoneVerificationToken: token }),
    ).expect(201);
  });

  it('hoarding per account: the limit also counts orders placed with other phones', async () => {
    const { b, phone } = await customer();
    const v = await variant(100);
    const online = (p: string) =>
      orderBody(p, [{ variantId: v.id, quantity: 1 }], { paymentMethod: 'bkash' });
    await place(b, online(phone)).expect(201);
    await place(b, online(newPhone())).expect(201);
    const third = await place(b, online(newPhone())).expect(409);
    expect(errorCode(third)).toBe('TOO_MANY_UNPAID_ORDERS');
  });

  it('per-variant guard: unpaid online orders hold at most half the stock (min 3 units)', async () => {
    const v = await variant(10);
    const order = async (paymentMethod: string, quantity = 2) => {
      const b = await browser(app);
      const phone = newPhone();
      const extra =
        paymentMethod === 'cod' ? { phoneVerificationToken: await checkoutToken(b, phone) } : {};
      return place(
        b,
        orderBody(phone, [{ variantId: v.id, quantity }], { paymentMethod, ...extra }),
      );
    };
    // 6 parallel online orders of 2 units: cap = max(3, floor(10 × 0.5)) = 5 → 2 fit.
    const responses = await Promise.all(Array.from({ length: 6 }, () => order('bkash')));
    expect(tally(responses)).toEqual({ '201': 2, '409 TOO_MANY_PENDING_PAYMENTS': 4 });
    const rejected = responses.find((r) => r.status === 409)!;
    expect(rejected.body).toEqual({
      code: 'TOO_MANY_PENDING_PAYMENTS',
      message:
        'Many customers are paying for this item right now. Please try again in a few minutes or choose cash on delivery.',
      details: { variantIds: [v.id] },
    });
    expect(await stockOf(v.id)).toBe(6);
    // Cash on delivery still works for the rest.
    expect((await order('cod')).status).toBe(201);
    expect(await stockOf(v.id)).toBe(4);
    // Small stock: the floor of 3 units lets a scarce item be paid online.
    const small = await variant(3);
    const b = await browser(app);
    await place(
      b,
      orderBody(newPhone(), [{ variantId: small.id, quantity: 3 }], { paymentMethod: 'card' }),
    ).expect(201);
  });

  it('one phone verification token, 10 parallel COD orders (different keys) → exactly 1 order', async () => {
    const b = await browser(app);
    const phone = newPhone();
    const v = await variant(100);
    const token = await checkoutToken(b, phone);
    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        place(
          b,
          orderBody(phone, [{ variantId: v.id, quantity: 1 }], { phoneVerificationToken: token }),
        ),
      ),
    );
    const counts = tally(responses);
    expect(counts['201']).toBe(1);
    expect(
      Object.keys(counts).every((k) =>
        ['201', '409 IDEMPOTENCY_IN_PROGRESS', '403 PHONE_NOT_VERIFIED'].includes(k),
      ),
    ).toBe(true);
    expect(await prisma.order.count({ where: { phone } })).toBe(1);
    expect(await stockOf(v.id)).toBe(99);
    report('one OTP token ×10', counts);
  });

  it('cancel ×5 in parallel → one release: stock and coupon used_count back exactly once', async () => {
    const { b, phone } = await customer();
    const v = await variant(30);
    const qty = Math.ceil(100_000 / v.price);
    const coupon = await prisma.coupon.findUniqueOrThrow({ where: { code: 'FLAT100' } });
    const { order } = created(
      await place(
        b,
        orderBody(phone, [{ variantId: v.id, quantity: qty }], { couponCode: 'FLAT100' }),
      ).expect(201),
    );
    const responses = await Promise.all(
      Array.from({ length: 5 }, () => b.post(`/me/orders/${order.orderNumber}/cancel`)),
    );
    const counts: Record<string, number> = {};
    for (const r of responses) {
      const k = r.status === 200 ? '200' : `${r.status} ${errorCode(r)}`;
      counts[k] = (counts[k] ?? 0) + 1;
    }
    expect(counts).toEqual({ '200': 1, '409 ORDER_NOT_CANCELLABLE': 4 });
    expect(await stockOf(v.id)).toBe(30);
    expect((await prisma.coupon.findUniqueOrThrow({ where: { id: coupon.id } })).usedCount).toBe(
      coupon.usedCount,
    );
    expect(await prisma.inventoryMovement.count({ where: { orderId: order.id } })).toBe(2);
    report('cancel ×5', counts);
  });

  it('cancel and expire in parallel on one overdue order (10 rounds) → released exactly once', async () => {
    const expiry = app.get(PaymentExpiryService);
    const coupon = await prisma.coupon.findUniqueOrThrow({ where: { code: 'FLAT100' } });
    const outcomes: string[] = [];
    // Expire starts 0–40 ms after the HTTP cancels, so either side wins in some rounds.
    const expireAfter = (ms: number, id: string) =>
      new Promise((resolve) => setTimeout(resolve, ms)).then(() => expiry.expire(id));
    for (let round = 0; round < 10; round++) {
      nowMs = START;
      const { b, phone } = await customer();
      const v = await variant(30);
      const qty = Math.ceil(100_000 / v.price);
      const usedBefore = (await prisma.coupon.findUniqueOrThrow({ where: { id: coupon.id } }))
        .usedCount;
      const { order } = created(
        await place(
          b,
          orderBody(phone, [{ variantId: v.id, quantity: qty }], {
            paymentMethod: 'card',
            couponCode: 'FLAT100',
          }),
        ).expect(201),
      );
      nowMs = START + 31 * 60_000;
      const [c1, e1, c2, e2] = await Promise.all([
        b.post(`/me/orders/${order.orderNumber}/cancel`),
        expireAfter(round * 4, order.id),
        b.post(`/me/orders/${order.orderNumber}/cancel`),
        expireAfter(round * 4, order.id),
      ]);
      const cancels = [c1, c2].filter((r) => r.status === 200).length;
      const expires = [e1, e2].filter((e) => e === 'expired').length;
      expect([c1, c2].every((r) => r.status === 200 || r.status === 409)).toBe(true);
      expect(cancels + expires).toBe(1);
      outcomes.push(cancels ? 'cancel won' : 'expire won');
      expect(await stockOf(v.id)).toBe(30);
      expect((await prisma.coupon.findUniqueOrThrow({ where: { id: coupon.id } })).usedCount).toBe(
        usedBefore,
      );
      expect(await prisma.inventoryMovement.count({ where: { orderId: order.id } })).toBe(2);
    }
    report('cancel vs expire ×10 rounds', outcomes);
  });

  it('orders [A,B] and [B,A] in parallel: no deadlock or 500, stock exact', async () => {
    const { b, phone } = await customer();
    const a = await variant(5);
    const c = await variant(5);
    const responses = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        place(
          b,
          orderBody(
            phone,
            i % 2
              ? [
                  { variantId: a.id, quantity: 1 },
                  { variantId: c.id, quantity: 1 },
                ]
              : [
                  { variantId: c.id, quantity: 1 },
                  { variantId: a.id, quantity: 1 },
                ],
          ),
        ),
      ),
    );
    const counts = tally(responses);
    expect(counts).toEqual({ '201': 5, '409 CART_CHANGED': 15 });
    expect(await stockOf(a.id)).toBe(0);
    expect(await stockOf(c.id)).toBe(0);
    // Plenty of stock: all 20 succeed, both variants −20.
    const d = await variant(100);
    const e = await variant(100);
    // A second customer: the pending-COD guard allows at most 20 per phone (settings bound).
    const second = await customer();
    const many = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        place(
          second.b,
          orderBody(
            second.phone,
            i % 2
              ? [
                  { variantId: d.id, quantity: 1 },
                  { variantId: e.id, quantity: 1 },
                ]
              : [
                  { variantId: e.id, quantity: 1 },
                  { variantId: d.id, quantity: 1 },
                ],
          ),
        ),
      ),
    );
    expect(tally(many)).toEqual({ '201': 20 });
    expect(await stockOf(d.id)).toBe(80);
    expect(await stockOf(e.id)).toBe(80);
    report('[A,B]/[B,A] ×20, stock 5', counts);
  });

  it('idempotency claim older than 60 s is taken over: one order; the stale claim is fenced off', async () => {
    const { b, phone, userId } = await customer();
    const v = await variant(10);
    const key = randomUUID();
    const body = orderBody(phone, [{ variantId: v.id, quantity: 1 }]);
    const { captchaToken: _c, ...fingerprintBody } = createOrderSchema.parse(body);
    const idempotency = app.get(IdempotencyService);
    // A request that claimed the key and then died (never completed or released).
    const stale = await idempotency.claim(
      `orders:u:${userId}`,
      key,
      fingerprintOf(fingerprintBody),
      () => Promise.resolve(null),
    );
    expect(stale.kind).toBe('new');
    const inProgress = await place(b, body, key).expect(409);
    expect(errorCode(inProgress)).toBe('IDEMPOTENCY_IN_PROGRESS');
    nowMs = START + (IDEMPOTENCY_LOCK_SECONDS + 1) * 1000;
    const taken = created(await place(b, body, key).expect(201));
    const replay = created(await place(b, body, key).expect(201));
    expect(replay.order.id).toBe(taken.order.id);
    // The stale request can neither release the key nor complete it with another order.
    if (stale.kind !== 'new') throw new Error('unreachable');
    await idempotency.release(stale);
    await expect(
      prisma.$transaction((tx) => idempotency.complete(tx, stale, taken.order.id)),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_IN_PROGRESS' });
    const row = await prisma.idempotencyKey.findFirstOrThrow({ where: { key } });
    expect(row).toMatchObject({ status: 'completed', orderId: taken.order.id });
    expect(await prisma.order.count({ where: { items: { some: { variantId: v.id } } } })).toBe(1);
  });

  it('pending COD limit 3: 5 parallel → 3 created, 2 TOO_MANY_PENDING_ORDERS; cancel or confirm frees a slot', async () => {
    await setCodLimit(3);
    try {
      const { b, phone } = await customer();
      const v = await variant(100);
      const cod = () => place(b, orderBody(phone, [{ variantId: v.id, quantity: 1 }]));
      const responses = await Promise.all(Array.from({ length: 5 }, cod));
      const counts = tally(responses);
      expect(counts).toEqual({ '201': 3, '409 TOO_MANY_PENDING_ORDERS': 2 });
      expect(responses.find((r) => r.status === 409)!.body).toEqual({
        code: 'TOO_MANY_PENDING_ORDERS',
        message:
          'You already have several orders waiting for confirmation. Please wait until we confirm them, or cancel one, before placing a new order.',
      });
      expect(await stockOf(v.id)).toBe(97);
      const placed = responses.filter((r) => r.status === 201).map((r) => created(r).order);

      // Online orders are not counted against (nor blocked by) the COD limit.
      await place(
        b,
        orderBody(phone, [{ variantId: v.id, quantity: 1 }], { paymentMethod: 'bkash' }),
      ).expect(201);

      // A guest checkout with the same phone counts too; the rejected OTP claim is released …
      const guest = await browser(app);
      const token = await checkoutToken(guest, phone);
      const guestBody = orderBody(phone, [{ variantId: v.id, quantity: 1 }], {
        phoneVerificationToken: token,
      });
      expect(errorCode(await place(guest, guestBody).expect(409))).toBe('TOO_MANY_PENDING_ORDERS');

      // … so after a cancel the same token places the order.
      await b.post(`/me/orders/${placed[0]!.orderNumber}/cancel`).expect(200);
      await place(guest, guestBody).expect(201);
      expect(errorCode(await cod().expect(409))).toBe('TOO_MANY_PENDING_ORDERS');

      // Confirmed (and later) orders do not count.
      await prisma.order.update({ where: { id: placed[1]!.id }, data: { status: 'confirmed' } });
      await cod().expect(201);
      expect(errorCode(await cod().expect(409))).toBe('TOO_MANY_PENDING_ORDERS');
      report('pending COD ×5, limit 3', counts);
    } finally {
      await setCodLimit(20);
    }
  });

  it('pending COD limit counts per account across phones', async () => {
    await setCodLimit(2);
    try {
      const { b, phone } = await customer();
      const v = await variant(100);
      await place(b, orderBody(phone, [{ variantId: v.id, quantity: 1 }])).expect(201);
      const other = newPhone();
      const token = await checkoutToken(b, other);
      await place(
        b,
        orderBody(other, [{ variantId: v.id, quantity: 1 }], { phoneVerificationToken: token }),
      ).expect(201);
      const third = newPhone();
      const token3 = await checkoutToken(b, third);
      const res = await place(
        b,
        orderBody(third, [{ variantId: v.id, quantity: 1 }], { phoneVerificationToken: token3 }),
      ).expect(409);
      expect(errorCode(res)).toBe('TOO_MANY_PENDING_ORDERS');
    } finally {
      await setCodLimit(20);
    }
  });

  it('ledger invariant: every variant’s order movements equal its live ordered quantity', async () => {
    const mismatches = await prisma.$queryRaw<Array<{ variant_id: string }>>`
      WITH moved AS (
        SELECT variant_id, -sum(delta)::int AS qty FROM inventory_movements
        WHERE order_id IS NOT NULL GROUP BY variant_id),
      ordered AS (
        SELECT oi.variant_id, sum(oi.quantity)::int AS qty
        FROM order_items oi JOIN orders o ON o.id = oi.order_id
        WHERE o.status <> 'cancelled' AND o.created_at >= ${new Date(START - 1000)}
        GROUP BY oi.variant_id)
      SELECT coalesce(m.variant_id, o.variant_id) AS variant_id
      FROM moved m FULL JOIN ordered o ON o.variant_id = m.variant_id
      WHERE coalesce(m.qty, 0) <> coalesce(o.qty, 0)`;
    expect(mismatches).toEqual([]);
    const last = await prisma.$queryRaw<Array<{ id: string }>>`
      SELECT v.id FROM product_variants v
      JOIN LATERAL (SELECT stock_after FROM inventory_movements m WHERE m.variant_id = v.id
                    ORDER BY created_at DESC, id DESC LIMIT 1) m ON true
      WHERE m.stock_after <> v.stock
        AND EXISTS (SELECT 1 FROM inventory_movements o
                    WHERE o.variant_id = v.id AND o.order_id IS NOT NULL)`;
    expect(last).toEqual([]);
  });
});
