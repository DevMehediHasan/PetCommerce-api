import { randomUUID } from 'node:crypto';

import type { NestExpressApplication } from '@nestjs/platform-express';
import { Redis } from 'ioredis';
import request, { type Response } from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { seedDemo } from '../prisma/seed/demo.js';
import type { CreateOrderResponse, Order, Paginated } from '../src/contract/types/index.js';
import { API_PREFIX, createApp } from '../src/bootstrap.js';
import type { PrismaClient } from '../src/generated/prisma/client.js';
import type { AdminOrderListItem } from '../src/modules/orders/admin/admin-orders.service.js';
import { MockGateway } from '../src/modules/payments/gateway/mock.gateway.js';
import { PaymentExpiryService } from '../src/modules/payments/payment-expiry.service.js';
import { loggedInAdmin } from './helpers/admin.js';
import { type Browser, browser, newCustomer } from './helpers/customer.js';
import { createTestPrisma, truncateAll } from './helpers/db.js';
import { testEnv } from './helpers/test-env.js';

const START = Date.parse('2026-12-27T06:00:00.000Z');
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
let mock: MockGateway;
let location: { divisionId: string; districtId: string; areaId: string };
let pool: Array<{ id: string; productId: string; price: number }> = [];

const report = (name: string, value: unknown) => {
  if (process.env.ORDERS_REPORT) {
    process.stdout.write(`[admin-orders] ${name}: ${JSON.stringify(value)}\n`);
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
  mock = app.get(MockGateway);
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
  // One variant per product (sold_count checks per product stay exact).
  const candidates = await prisma.$queryRaw<typeof pool>`
    SELECT DISTINCT ON (v.product_id) v.id, v.product_id AS "productId", v.price
    FROM product_variants v JOIN products p ON p.id = v.product_id
    WHERE p.status = 'active' AND p.deleted_at IS NULL AND v.deleted_at IS NULL
      AND v.price BETWEEN 20000 AND 150000
    ORDER BY v.product_id, v.id`;
  const quote = await (
    await browser(app)
  )
    .post('/cart/quote', { items: candidates.map((v) => ({ variantId: v.id, quantity: 1 })) })
    .expect(200);
  const ok = new Set(
    (quote.body as { items: Array<{ variantId: string; issue?: string }> }).items
      .filter((i) => !i.issue)
      .map((i) => i.variantId),
  );
  pool = candidates.filter((v) => ok.has(v.id));
}, 120_000);

beforeEach(async () => {
  await redis.flushdb();
  nowMs += 60 * 60_000; // each test well past the earlier ones' payment deadlines
});

afterAll(async () => {
  await app?.close();
  await redis?.quit();
  await prisma?.$disconnect();
});

/* ─── Helpers ─────────────────────────────────────────────────────────────── */

type Role = 'admin' | 'manager' | 'editor' | 'order_handler';
const admin = (role: Role = 'order_handler') => loggedInAdmin(app, prisma, role, stepClock);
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

async function variant(stock: number) {
  const next = pool.shift();
  if (!next) throw new Error('variant pool exhausted');
  await prisma.productVariant.update({ where: { id: next.id }, data: { stock } });
  return next;
}
const stockOf = async (id: string) =>
  (await prisma.productVariant.findUniqueOrThrow({ where: { id } })).stock;
const ledgerSum = async (variantId: string, orderId: string) =>
  (
    await prisma.inventoryMovement.aggregate({
      where: { variantId, orderId },
      _sum: { delta: true },
    })
  )._sum.delta ?? 0;
const soldOf = async (productId: string) =>
  (await prisma.product.findUniqueOrThrow({ where: { id: productId } })).soldCount;
const orderRow = (id: string) => prisma.order.findUniqueOrThrow({ where: { id } });
const couponUsed = async () =>
  (await prisma.coupon.findUniqueOrThrow({ where: { code: 'FLAT100' } })).usedCount;

let phoneCounter = 0;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Delays (ms) per contender, rotated per round so each one goes first sometimes. */
const stagger = (round: number, n: number) =>
  Array.from({ length: n }, (_, i) => ((i + round) % n) * 40);
const newPhone = () => `0161${String(++phoneCounter).padStart(7, '0')}`;
const address = (phone: string) => ({
  fullName: 'Karim Mia',
  phone,
  ...location,
  addressLine: 'House 3, Road 9',
});

type Line = { variantId: string; quantity: number };

async function codOrder(lines: Line[], couponCode?: string) {
  const c = await newCustomer(app, newPhone());
  const res = await c.b
    .post('/orders', {
      items: lines,
      shippingAddress: address(c.phone),
      paymentMethod: 'cod',
      captchaToken: 'test',
      ...(couponCode ? { couponCode } : {}),
    })
    .set('Idempotency-Key', randomUUID())
    .expect(201);
  return { ...c, order: (res.body as CreateOrderResponse).order };
}

async function onlineOrder(lines: Line[], couponCode?: string) {
  const b = await browser(app);
  const phone = newPhone();
  const res = await b
    .post('/orders', {
      items: lines,
      shippingAddress: address(phone),
      paymentMethod: 'bkash',
      captchaToken: 'test',
      ...(couponCode ? { couponCode } : {}),
    })
    .set('Idempotency-Key', randomUUID())
    .expect(201);
  const body = res.body as CreateOrderResponse;
  return { b, phone, order: body.order, sessionId: body.payment!.id };
}

async function ipn(sessionId: string) {
  return request(app.getHttpServer())
    .post(`/${API_PREFIX}/payments/ipn/mock`)
    .send((await mock.ipnBody(sessionId))!);
}
async function pay(sessionId: string) {
  await mock.complete(sessionId, 'success');
  const res = await ipn(sessionId);
  expect(res.status).toBe(200);
}

const versionOf = async (id: string) => (await orderRow(id)).version;

function move(b: Browser, id: string, version: number, to: string, extra: object = {}) {
  return b.post(`/admin/orders/${id}/status`, { version, to, ...extra });
}
const courier = { name: 'Pathao', trackingNumber: 'PTH-123456' };

/** Moves an order forward (COD or paid) to the given status, returns its version. */
async function advance(
  b: Browser,
  id: string,
  target: 'confirmed' | 'packed' | 'shipped' | 'delivered',
) {
  const steps = ['confirmed', 'packed', 'shipped', 'delivered'] as const;
  for (const to of steps.slice(0, steps.indexOf(target) + 1)) {
    const row = await orderRow(id);
    if (steps.indexOf(row.status as (typeof steps)[number]) >= steps.indexOf(to)) continue;
    await move(b, id, row.version, to, to === 'shipped' ? { courier } : {}).expect(200);
  }
  return versionOf(id);
}

/* ─── Status changes ──────────────────────────────────────────────────────── */

describe('status changes', () => {
  it('COD: confirm → pack → ship (courier rules, https only) → deliver; COD paid and sold_count + on delivery', async () => {
    const { b } = await admin('order_handler');
    const v = await variant(20);
    const c = await codOrder([{ variantId: v.id, quantity: 2 }]);
    const id = c.order.id;
    const soldBefore = await soldOf(v.productId);

    let version = await versionOf(id);
    const confirmed = await move(b, id, version, 'confirmed').expect(200);
    expect(confirmed.body).toMatchObject({ status: 'confirmed', paymentStatus: 'unpaid' });
    version = await advance(b, id, 'packed');

    // Courier rules.
    const ship = (body: object) => move(b, id, version, 'shipped', body);
    for (const [body, field] of [
      [{}, 'courier.name'],
      [{ courier: { name: 'Pathao' } }, 'courier.trackingNumber'],
      [{ courier: { name: '', trackingNumber: 'X1' } }, 'courier.name'],
      [{ courier: { ...courier, trackingUrl: 'javascript:alert(1)' } }, 'courier.trackingUrl'],
      [
        { courier: { ...courier, trackingUrl: 'http://track.example.com/1' } },
        'courier.trackingUrl',
      ],
      [
        { courier: { ...courier, trackingUrl: 'https://user:pw@track.example.com/1' } },
        'courier.trackingUrl',
      ],
    ] as const) {
      const res = await ship(body);
      expect(errorOf(res), JSON.stringify(body)).toEqual({
        status: 422,
        code: 'VALIDATION_FAILED',
      });
      expect(Object.keys(res.body.details.fieldErrors)).toEqual([field]);
    }
    expect((await orderRow(id)).status).toBe('packed');
    const shipped = await ship({
      courier: { ...courier, trackingUrl: 'https://merchant.pathao.com/tracking/PTH-123456' },
      note: 'Arrives tomorrow',
    }).expect(200);
    expect(shipped.body).toMatchObject({
      status: 'shipped',
      courierName: 'Pathao',
      trackingNumber: 'PTH-123456',
      ownDelivery: false,
      actions: { deliver: true, deliveryFailed: true, cancel: false, return: false },
    });
    // The customer sees the courier and the notes, never staff fields.
    const mine = (await c.b.get(`/me/orders/${c.order.orderNumber}`).expect(200)).body as Order;
    expect(mine.courier).toEqual({
      name: 'Pathao',
      trackingNumber: 'PTH-123456',
      trackingUrl: 'https://merchant.pathao.com/tracking/PTH-123456',
    });
    expect(mine.statusHistory.map((e) => [e.status, e.note])).toEqual([
      ['pending', undefined],
      ['confirmed', 'Order confirmed'],
      ['packed', 'Packed and ready to ship'],
      ['shipped', 'Arrives tomorrow'],
    ]);
    for (const key of ['version', 'internalNote', 'ownDelivery', 'returnReason', 'customerIp']) {
      expect(mine).not.toHaveProperty(key);
    }

    version = await versionOf(id);
    const delivered = await move(b, id, version, 'delivered').expect(200);
    expect(delivered.body).toMatchObject({ status: 'delivered', paymentStatus: 'paid' });
    expect((await orderRow(id)).deliveredAt?.getTime()).toBe(nowMs);
    expect(await soldOf(v.productId)).toBe(soldBefore + 2);
    const events = await prisma.orderStatusEvent.findMany({ where: { orderId: id } });
    expect(events.filter((e) => e.actorType === 'admin')).toHaveLength(4);
    expect(
      await prisma.auditLog.count({ where: { entityId: id, action: 'order.status_changed' } }),
    ).toBe(4);
  });

  it('own delivery: tracking number optional; the customer sees no courier block', async () => {
    const { b } = await admin('manager');
    const v = await variant(5);
    const c = await codOrder([{ variantId: v.id, quantity: 1 }]);
    const version = await advance(b, c.order.id, 'packed');
    const res = await move(b, c.order.id, version, 'shipped', {
      courier: { name: 'Our rider Rafiq', ownDelivery: true },
    }).expect(200);
    expect(res.body).toMatchObject({ ownDelivery: true, trackingNumber: null });
    const mine = (await c.b.get(`/me/orders/${c.order.orderNumber}`).expect(200)).body as Order;
    expect(mine.courier).toBeNull();
    expect(mine.statusHistory.at(-1)?.note).toBe('Out for delivery with our delivery team');
  });

  it('online order not paid: confirm / pack / ship → 409 ORDER_NOT_PAID with a clear message; once paid it moves on', async () => {
    const { b } = await admin('manager');
    const v = await variant(10);
    const { order, sessionId } = await onlineOrder([{ variantId: v.id, quantity: 1 }]);
    const version = await versionOf(order.id);
    const res = await move(b, order.id, version, 'confirmed');
    expect(errorOf(res)).toEqual({ status: 409, code: 'ORDER_NOT_PAID' });
    expect(res.body.message).toBe(
      'This online order is not paid yet. It can be confirmed, packed or shipped only after the payment arrives.',
    );
    // Nothing was written.
    expect(await versionOf(order.id)).toBe(version);
    const detail = (await b.get(`/admin/orders/${order.id}`).expect(200)).body as {
      actions: Record<string, boolean>;
    };
    expect(detail.actions).toMatchObject({ confirm: false, cancel: true });

    // A paid order could never be shipped unpaid: force the state to check the rule holds later too.
    await prisma.order.update({ where: { id: order.id }, data: { status: 'confirmed' } });
    for (const to of ['packed']) {
      expect(errorOf(await move(b, order.id, await versionOf(order.id), to))).toEqual({
        status: 409,
        code: 'ORDER_NOT_PAID',
      });
    }
    await prisma.order.update({ where: { id: order.id }, data: { status: 'pending' } });

    await pay(sessionId);
    expect((await orderRow(order.id)).status).toBe('confirmed');
    await advance(b, order.id, 'shipped');
    expect((await orderRow(order.id)).status).toBe('shipped');
  });

  it('invalid transitions → 409 INVALID_ORDER_TRANSITION; cancel/returned through /status → 422; nothing written', async () => {
    const { b } = await admin('manager');
    const v = await variant(10);
    const { order } = await codOrder([{ variantId: v.id, quantity: 1 }]);
    const version = await versionOf(order.id);
    for (const to of ['packed', 'shipped', 'delivered']) {
      const res = await move(b, order.id, version, to, to === 'shipped' ? { courier } : {});
      expect(errorOf(res), to).toEqual({ status: 409, code: 'INVALID_ORDER_TRANSITION' });
      expect(res.body.details).toMatchObject({ from: 'pending', to });
    }
    for (const to of ['cancelled', 'returned', 'pending', 'bogus']) {
      expect(errorOf(await move(b, order.id, version, to))).toEqual({
        status: 422,
        code: 'VALIDATION_FAILED',
      });
    }
    // Courier on a non-shipping step.
    expect(errorOf(await move(b, order.id, version, 'confirmed', { courier }))).toEqual({
      status: 422,
      code: 'VALIDATION_FAILED',
    });
    expect(await versionOf(order.id)).toBe(version);
    // Delivered cannot go back.
    const delivered = await advance(b, order.id, 'delivered');
    expect(errorOf(await move(b, order.id, delivered, 'confirmed'))).toEqual({
      status: 409,
      code: 'INVALID_ORDER_TRANSITION',
    });
  });

  it('two admins, same version ×10 in parallel: exactly one 200, the rest 409 VERSION_CONFLICT; one event', async () => {
    const a = await admin('manager');
    const c2 = await admin('order_handler');
    const v = await variant(10);
    const { order } = await codOrder([{ variantId: v.id, quantity: 1 }]);
    const version = await versionOf(order.id);
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        move((i % 2 ? a : c2).b, order.id, version, 'confirmed'),
      ),
    );
    report('confirm ×10 same version', tally(results));
    expect(tally(results)).toEqual({ '200': 1, '409 VERSION_CONFLICT': 9 });
    for (const r of results.filter((r) => r.status === 409)) {
      expect(r.body.details.currentVersion).toBeGreaterThan(version);
    }
    expect(
      await prisma.orderStatusEvent.count({ where: { orderId: order.id, status: 'confirmed' } }),
    ).toBe(1);
  });

  it('orders.version goes up on every path: admin, customer cancel, expiry, settle, revive, note', async () => {
    const { b } = await admin('manager');
    // Admin + note.
    const v1 = await variant(10);
    const cod = await codOrder([{ variantId: v1.id, quantity: 1 }]);
    let version = await versionOf(cod.order.id);
    await move(b, cod.order.id, version, 'confirmed').expect(200);
    expect(await versionOf(cod.order.id)).toBeGreaterThan(version);
    version = await versionOf(cod.order.id);
    await b
      .put(`/admin/orders/${cod.order.id}/note`, { version, internalNote: 'Call first' })
      .expect(200);
    expect(await versionOf(cod.order.id)).toBeGreaterThan(version);

    // Customer cancel.
    const v2 = await variant(10);
    const mine = await codOrder([{ variantId: v2.id, quantity: 1 }]);
    version = await versionOf(mine.order.id);
    await mine.b.post(`/me/orders/${mine.order.orderNumber}/cancel`).expect(200);
    expect(await versionOf(mine.order.id)).toBeGreaterThan(version);

    // Settle.
    const v3 = await variant(10);
    const paid = await onlineOrder([{ variantId: v3.id, quantity: 1 }]);
    version = await versionOf(paid.order.id);
    await pay(paid.sessionId);
    expect(await versionOf(paid.order.id)).toBeGreaterThan(version);

    // Expiry, then revive.
    const v4 = await variant(10);
    const late = await onlineOrder([{ variantId: v4.id, quantity: 1 }]);
    version = await versionOf(late.order.id);
    nowMs += 33 * 60_000;
    expect(await app.get(PaymentExpiryService).expire(late.order.id)).toBe('expired');
    const expired = await versionOf(late.order.id);
    expect(expired).toBeGreaterThan(version);
    await pay(late.sessionId);
    const revived = await orderRow(late.order.id);
    expect(revived.status).toBe('confirmed');
    expect(revived.version).toBeGreaterThan(expired);

    // A form loaded before any of these is refused.
    const fresh = await admin('manager');
    expect(errorOf(await move(fresh.b, late.order.id, version, 'packed'))).toEqual({
      status: 409,
      code: 'VERSION_CONFLICT',
    });
  });
});

/* ─── Cancel ──────────────────────────────────────────────────────────────── */

describe('admin cancel', () => {
  it('reason required ("other" needs a note); stock and coupon back once; customer sees a plain note; never revived', async () => {
    const { b, id: adminId } = await admin('order_handler');
    const v = await variant(20);
    const qty = Math.ceil(100_000 / v.price);
    const used = await couponUsed();
    const c = await codOrder([{ variantId: v.id, quantity: qty }], 'FLAT100');
    expect(await couponUsed()).toBe(used + 1);
    const version = await advance(b, c.order.id, 'packed');
    for (const body of [{ version }, { version, reason: 'other' }, { version, reason: 'bored' }]) {
      expect(errorOf(await b.post(`/admin/orders/${c.order.id}/cancel`, body))).toEqual({
        status: 422,
        code: 'VALIDATION_FAILED',
      });
    }
    const res = await b
      .post(`/admin/orders/${c.order.id}/cancel`, { version, reason: 'out_of_stock' })
      .expect(200);
    expect(res.body).toMatchObject({ status: 'cancelled', cancelledReason: 'admin:out_of_stock' });
    expect(await stockOf(v.id)).toBe(20);
    expect(await ledgerSum(v.id, c.order.id)).toBe(0);
    expect(await couponUsed()).toBe(used);
    expect(await prisma.couponRedemption.count({ where: { orderId: c.order.id } })).toBe(0);
    const mine = (await c.b.get(`/me/orders/${c.order.orderNumber}`).expect(200)).body as Order;
    expect(mine.statusHistory.at(-1)).toMatchObject({
      status: 'cancelled',
      note: 'Cancelled: an item is out of stock',
    });
    const event = await prisma.orderStatusEvent.findFirstOrThrow({
      where: { orderId: c.order.id, status: 'cancelled' },
    });
    expect(event).toMatchObject({ actorType: 'admin', adminUserId: adminId });
    // Cancelled → nothing more.
    expect(
      errorOf(
        await b.post(`/admin/orders/${c.order.id}/cancel`, {
          version: await versionOf(c.order.id),
          reason: 'other',
          note: 'again',
        }),
      ),
    ).toEqual({ status: 409, code: 'INVALID_ORDER_TRANSITION' });
    // Shipped orders cannot be cancelled (delivery failed instead).
    const v2 = await variant(5);
    const s = await codOrder([{ variantId: v2.id, quantity: 1 }]);
    const shippedVersion = await advance(b, s.order.id, 'shipped');
    expect(
      errorOf(
        await b.post(`/admin/orders/${s.order.id}/cancel`, {
          version: shippedVersion,
          reason: 'customer_request',
        }),
      ),
    ).toEqual({ status: 409, code: 'INVALID_ORDER_TRANSITION' });
  });

  it('paid online order: pending refund (admin_cancel) of the full total; paymentStatus stays paid; a late IPN changes nothing', async () => {
    const { b } = await admin('order_handler');
    const v = await variant(10);
    const o = await onlineOrder([{ variantId: v.id, quantity: 2 }]);
    await pay(o.sessionId);
    const version = await versionOf(o.order.id);
    const res = await b
      .post(`/admin/orders/${o.order.id}/cancel`, { version, reason: 'customer_request' })
      .expect(200);
    expect(res.body).toMatchObject({
      status: 'cancelled',
      paymentStatus: 'paid',
      money: { refundable: 0 },
    });
    const refunds = await prisma.refund.findMany({ where: { orderId: o.order.id } });
    expect(refunds.map((r) => [r.reason, r.amount, r.status, r.method])).toEqual([
      ['admin_cancel', o.order.total, 'pending', 'bkash'],
    ]);
    expect(refunds[0]!.paymentId).not.toBeNull();
    expect(await stockOf(v.id)).toBe(10);
    // The same IPN again: no second refund, no revive.
    await ipn(o.sessionId);
    expect(await prisma.refund.count({ where: { orderId: o.order.id } })).toBe(1);
    expect((await orderRow(o.order.id)).status).toBe('cancelled');
  });

  it('admin cancel vs customer cancel vs expiry in parallel ×6: exactly one cancel; stock and coupon back once', async () => {
    const outcomes: Array<Record<string, unknown>> = [];
    for (let round = 0; round < 6; round++) {
      const v = await variant(30);
      const qty = Math.ceil(100_000 / v.price);
      const c = await newCustomer(app, newPhone());
      const res = await c.b
        .post('/orders', {
          items: [{ variantId: v.id, quantity: qty }],
          shippingAddress: address(c.phone),
          paymentMethod: 'bkash',
          captchaToken: 'test',
          couponCode: 'FLAT100',
        })
        .set('Idempotency-Key', randomUUID())
        .expect(201);
      const order = (res.body as CreateOrderResponse).order;
      const used = await couponUsed();
      const version = await versionOf(order.id);
      nowMs += 33 * 60_000;
      const { b } = await admin('manager');
      const d = stagger(round, 3);
      const [admin_, customer_, expiry] = await Promise.all([
        sleep(d[0]!).then(() =>
          b.post(`/admin/orders/${order.id}/cancel`, { version, reason: 'payment_issue' }),
        ),
        sleep(d[1]!).then(() => c.b.post(`/me/orders/${order.orderNumber}/cancel`)),
        sleep(d[2]!).then(() => app.get(PaymentExpiryService).expire(order.id)),
      ]);
      outcomes.push({ admin: admin_.status, customer: customer_.status, expiry });
      const wins = [admin_.status === 200, customer_.status === 200, expiry === 'expired'];
      expect(wins.filter(Boolean)).toHaveLength(1);
      expect([200, 409]).toContain(admin_.status);
      expect([200, 409]).toContain(customer_.status);
      expect(await stockOf(v.id)).toBe(30);
      expect(await ledgerSum(v.id, order.id)).toBe(0);
      expect(await couponUsed()).toBe(used - 1);
      expect(
        await prisma.orderStatusEvent.count({ where: { orderId: order.id, status: 'cancelled' } }),
      ).toBe(1);
    }
    report('admin vs customer vs expiry ×6', outcomes);
  });

  it('admin confirm vs payment settle vs expiry in parallel ×6: never a wrong state', async () => {
    const finals: string[] = [];
    for (let round = 0; round < 6; round++) {
      const v = await variant(10);
      const o = await onlineOrder([{ variantId: v.id, quantity: 1 }]);
      const version = await versionOf(o.order.id);
      await mock.complete(o.sessionId, 'success');
      nowMs += 33 * 60_000;
      const { b } = await admin('manager');
      const d = stagger(round, 3);
      const [confirm, settle, expiry] = await Promise.all([
        sleep(d[0]!).then(() => move(b, o.order.id, version, 'confirmed')),
        sleep(d[1]!).then(() => ipn(o.sessionId)),
        sleep(d[2]!).then(() => app.get(PaymentExpiryService).expire(o.order.id)),
      ]);
      // The admin can never confirm an unpaid online order (or a state it did not see).
      expect([409]).toContain(confirm.status);
      expect(['ORDER_NOT_PAID', 'VERSION_CONFLICT', 'INVALID_ORDER_TRANSITION']).toContain(
        errorOf(confirm).code,
      );
      expect(settle.status).toBe(200);
      const row = await orderRow(o.order.id);
      // The money was paid at the gateway: either the order is confirmed + paid (expiry's verify
      // or the IPN settled it first) or it expired and the late payment revived it.
      expect(row).toMatchObject({ status: 'confirmed', paymentStatus: 'paid' });
      expect(await stockOf(v.id)).toBe(9);
      expect(await ledgerSum(v.id, o.order.id)).toBe(-1);
      expect(await prisma.refund.count({ where: { orderId: o.order.id } })).toBe(0);
      finals.push(`${errorOf(confirm).code}/${expiry}`);
    }
    report('admin confirm vs settle vs expiry ×6', finals);
  });
});

/* ─── Delivery failed and returns ─────────────────────────────────────────── */

describe('delivery failed', () => {
  it('COD: lines restocked (damaged ones not, no zero ledger row), coupon released, sold_count unchanged, still unpaid', async () => {
    const { b } = await admin('order_handler');
    const v1 = await variant(20);
    const v2 = await variant(20);
    const qty = Math.ceil(100_000 / v1.price);
    const used = await couponUsed();
    const c = await codOrder(
      [
        { variantId: v1.id, quantity: qty },
        { variantId: v2.id, quantity: 1 },
      ],
      'FLAT100',
    );
    const sold = [await soldOf(v1.productId), await soldOf(v2.productId)];
    const version = await advance(b, c.order.id, 'shipped');
    const items = (await prisma.orderItem.findMany({ where: { orderId: c.order.id } })).sort(
      (x, y) => (x.variantId === v1.id ? -1 : y.variantId === v1.id ? 1 : 0),
    );
    // Note required.
    expect(
      errorOf(await b.post(`/admin/orders/${c.order.id}/delivery-failed`, { version })),
    ).toEqual({ status: 422, code: 'VALIDATION_FAILED' });
    const res = await b
      .post(`/admin/orders/${c.order.id}/delivery-failed`, {
        version,
        note: 'Customer refused the parcel',
        items: [{ itemId: items[1]!.id, disposition: 'damaged' }],
      })
      .expect(200);
    expect(res.body).toMatchObject({
      status: 'returned',
      returnReason: 'delivery_failed',
      paymentStatus: 'unpaid',
      coupon: { code: 'FLAT100', released: true },
    });
    expect(await stockOf(v1.id)).toBe(20);
    expect(await stockOf(v2.id)).toBe(19); // damaged: stays out
    const moves = await prisma.inventoryMovement.findMany({ where: { orderId: c.order.id } });
    expect(moves.every((m) => m.delta !== 0)).toBe(true);
    expect(
      moves.filter((m) => m.reason === 'return_restock').map((m) => [m.variantId, m.delta]),
    ).toEqual([[v1.id, qty]]);
    const lines = await prisma.orderReturnItem.findMany({ where: { orderId: c.order.id } });
    expect(lines.map((l) => [l.orderItemId, l.disposition]).sort()).toEqual(
      [
        [items[0]!.id, 'restock'],
        [items[1]!.id, 'damaged'],
      ].sort(),
    );
    expect(await couponUsed()).toBe(used);
    expect([await soldOf(v1.productId), await soldOf(v2.productId)]).toEqual(sold);
    expect(await prisma.refund.count({ where: { orderId: c.order.id } })).toBe(0);
    const mine = (await c.b.get(`/me/orders/${c.order.orderNumber}`).expect(200)).body as Order;
    expect(mine.statusHistory.at(-1)).toMatchObject({
      status: 'returned',
      note: 'Delivery not completed — the parcel came back to us',
    });
    // Not from other states.
    const other = await codOrder([{ variantId: v1.id, quantity: 1 }]);
    const ov = await advance(b, other.order.id, 'packed');
    expect(
      errorOf(
        await b.post(`/admin/orders/${other.order.id}/delivery-failed`, { version: ov, note: 'x' }),
      ),
    ).toEqual({ status: 409, code: 'INVALID_ORDER_TRANSITION' });
  });

  it('×10 in parallel on a paid online order: one 200; stock, coupon and refund row exactly once', async () => {
    const a = await admin('manager');
    const h = await admin('order_handler');
    const v = await variant(30);
    const qty = Math.ceil(100_000 / v.price);
    const used = await couponUsed();
    const o = await onlineOrder([{ variantId: v.id, quantity: qty }], 'FLAT100');
    await pay(o.sessionId);
    expect(await couponUsed()).toBe(used + 1);
    const version = await advance(a.b, o.order.id, 'shipped');
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        (i % 2 ? a : h).b.post(`/admin/orders/${o.order.id}/delivery-failed`, {
          // Half with the version they loaded, half re-reading it (a fresh form).
          version: i < 5 ? version : undefined,
          note: `try ${i}`,
        }),
      ),
    );
    // The fresh-form half sent no version: 422. Of the loaded half, exactly one wins.
    const loaded = results.slice(0, 5);
    report('delivery-failed ×5 same version', tally(loaded));
    expect(tally(loaded)).toEqual({ '200': 1, '409 VERSION_CONFLICT': 4 });
    expect(tally(results.slice(5))).toEqual({ '422 VALIDATION_FAILED': 5 });
    // Again with the current version (an admin who reloaded): the order is already returned.
    const again = await Promise.all(
      Array.from({ length: 5 }, async () =>
        a.b.post(`/admin/orders/${o.order.id}/delivery-failed`, {
          version: await versionOf(o.order.id),
          note: 'again',
        }),
      ),
    );
    expect(tally(again)).toEqual({ '409 INVALID_ORDER_TRANSITION': 5 });

    expect(await stockOf(v.id)).toBe(30);
    expect(await ledgerSum(v.id, o.order.id)).toBe(0);
    expect(await couponUsed()).toBe(used);
    const refunds = await prisma.refund.findMany({ where: { orderId: o.order.id } });
    expect(refunds.map((r) => [r.reason, r.amount, r.status])).toEqual([
      ['delivery_failed', o.order.total, 'pending'],
    ]);
    expect(await prisma.orderReturnItem.count({ where: { orderId: o.order.id } })).toBe(1);
    expect((await orderRow(o.order.id)).paymentStatus).toBe('paid');
  });
});

describe('returns (whole order)', () => {
  it('delivered → returned: every line listed, restock/damaged, sold_count −, coupon kept, optional pending refund within the paid amount', async () => {
    const { b } = await admin('order_handler');
    const v1 = await variant(20);
    const v2 = await variant(20);
    const qty = Math.ceil(100_000 / v1.price);
    const c = await codOrder(
      [
        { variantId: v1.id, quantity: qty },
        { variantId: v2.id, quantity: 2 },
      ],
      'FLAT100',
    );
    const sold1 = await soldOf(v1.productId);
    const version = await advance(b, c.order.id, 'delivered');
    expect(await soldOf(v1.productId)).toBe(sold1 + qty);
    const used = await couponUsed();
    const items = await prisma.orderItem.findMany({ where: { orderId: c.order.id } });
    const i1 = items.find((i) => i.variantId === v1.id)!;
    const i2 = items.find((i) => i.variantId === v2.id)!;
    const ret = (body: object) =>
      b.post(`/admin/orders/${c.order.id}/return`, { version, note: 'Wrong size', ...body });

    // Partial return refused: every line.
    const partial = await ret({ items: [{ itemId: i1.id, disposition: 'restock' }] });
    expect(errorOf(partial)).toEqual({ status: 422, code: 'VALIDATION_FAILED' });
    const all = [
      { itemId: i1.id, disposition: 'restock' },
      { itemId: i2.id, disposition: 'damaged' },
    ];
    // Refund above what was paid; COD needs a method (not card).
    expect(
      errorOf(await ret({ items: all, refund: { amount: c.order.total + 1, method: 'bkash' } })),
    ).toEqual({
      status: 422,
      code: 'REFUND_EXCEEDS_PAID',
    });
    expect(errorOf(await ret({ items: all, refund: { amount: 1000 } }))).toEqual({
      status: 422,
      code: 'VALIDATION_FAILED',
    });
    expect(errorOf(await ret({ items: all, refund: { amount: 1000, method: 'card' } }))).toEqual({
      status: 422,
      code: 'VALIDATION_FAILED',
    });
    expect(await versionOf(c.order.id)).toBe(version);

    const res = await ret({ items: all, refund: { amount: 50_000, method: 'bkash' } }).expect(200);
    expect(res.body).toMatchObject({
      status: 'returned',
      returnReason: 'customer_return',
      paymentStatus: 'paid',
      money: { refundable: c.order.total - 50_000 },
    });
    expect(await stockOf(v1.id)).toBe(20);
    expect(await stockOf(v2.id)).toBe(18);
    expect(await soldOf(v1.productId)).toBe(sold1);
    expect(await couponUsed()).toBe(used); // kept
    expect(await prisma.couponRedemption.count({ where: { orderId: c.order.id } })).toBe(1);
    const refunds = await prisma.refund.findMany({ where: { orderId: c.order.id } });
    expect(refunds.map((r) => [r.reason, r.amount, r.method, r.paymentId])).toEqual([
      ['customer_return', 50_000, 'bkash', null],
    ]);

    // A returned order cannot be returned again (or marked delivery-failed).
    const now = await versionOf(c.order.id);
    expect(
      errorOf(
        await b.post(`/admin/orders/${c.order.id}/return`, { version: now, note: 'x', items: all }),
      ),
    ).toEqual({ status: 409, code: 'INVALID_ORDER_TRANSITION' });
    expect(
      errorOf(
        await b.post(`/admin/orders/${c.order.id}/delivery-failed`, { version: now, note: 'x' }),
      ),
    ).toEqual({ status: 409, code: 'INVALID_ORDER_TRANSITION' });
    expect(await stockOf(v1.id)).toBe(20);
    expect(await soldOf(v1.productId)).toBe(sold1);
  });

  it('delivery-failed order cannot be returned; return window: 409 RETURN_WINDOW_PASSED, override with a note works', async () => {
    const { b } = await admin('manager');
    const v = await variant(20);
    const failed = await codOrder([{ variantId: v.id, quantity: 1 }]);
    let version = await advance(b, failed.order.id, 'shipped');
    await b
      .post(`/admin/orders/${failed.order.id}/delivery-failed`, { version, note: 'Not home' })
      .expect(200);
    const item = await prisma.orderItem.findFirstOrThrow({ where: { orderId: failed.order.id } });
    expect(
      errorOf(
        await b.post(`/admin/orders/${failed.order.id}/return`, {
          version: await versionOf(failed.order.id),
          note: 'x',
          items: [{ itemId: item.id, disposition: 'restock' }],
        }),
      ),
    ).toEqual({ status: 409, code: 'INVALID_ORDER_TRANSITION' });
    expect(await stockOf(v.id)).toBe(20);

    const late = await codOrder([{ variantId: v.id, quantity: 1 }]);
    await advance(b, late.order.id, 'delivered');
    const { returnWindowDays } = (
      await prisma.setting.findUniqueOrThrow({ where: { key: 'returns' } })
    ).value as { returnWindowDays: number };
    await prisma.order.update({
      where: { id: late.order.id },
      data: { deliveredAt: new Date(nowMs - (returnWindowDays + 1) * 86_400_000) },
    });
    version = await versionOf(late.order.id);
    const lateItem = await prisma.orderItem.findFirstOrThrow({ where: { orderId: late.order.id } });
    const body = {
      version,
      note: 'Came back late',
      items: [{ itemId: lateItem.id, disposition: 'restock' }],
    };
    const refused = await b.post(`/admin/orders/${late.order.id}/return`, body);
    expect(errorOf(refused)).toEqual({ status: 409, code: 'RETURN_WINDOW_PASSED' });
    expect(refused.body.details.returnWindowDays).toBe(returnWindowDays);
    await b
      .post(`/admin/orders/${late.order.id}/return`, { ...body, overrideWindow: true })
      .expect(200);
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { entityId: late.order.id, action: 'order.returned' },
    });
    expect(audit.after).toMatchObject({ overrideWindow: true, note: 'Came back late' });
  });
});

/* ─── List, detail, notes, permissions ────────────────────────────────────── */

describe('list, detail, notes, permissions', () => {
  it('Paginated list: order number / phone (any format), status, method, Dhaka dates; phones masked', async () => {
    const v = await variant(20);
    // Placed at 00:30 Dhaka time on the next day (18:30 UTC).
    const before = nowMs;
    const dhakaDay = new Date(before + 6 * 3600_000);
    dhakaDay.setUTCDate(dhakaDay.getUTCDate() + 1);
    const day = dhakaDay.toISOString().slice(0, 10);
    nowMs = Date.parse(`${day}T00:30:00+06:00`);
    const c = await codOrder([{ variantId: v.id, quantity: 1 }]);
    const { b } = await admin('order_handler');
    const list = async (query: string) =>
      (await b.get(`/admin/orders?${query}`).expect(200)).body as Paginated<AdminOrderListItem>;

    const byNumber = await list(`q=${c.order.orderNumber.toLowerCase()}`);
    expect(byNumber.items.map((i) => i.id)).toEqual([c.order.id]);
    expect(byNumber.items[0]).toMatchObject({
      phone: `${c.phone.slice(0, 3)}•••••${c.phone.slice(-3)}`,
      customerName: 'Karim Mia',
      paymentMethod: 'cod',
      itemCount: 1,
    });
    const intl = `+88${c.phone.slice(0, 5)}-${c.phone.slice(5)}`;
    expect((await list(`q=${encodeURIComponent(intl)}`)).items.map((i) => i.id)).toEqual([
      c.order.id,
    ]);
    expect(
      (await list(`from=${day}&to=${day}&paymentMethod=cod`)).items.map((i) => i.id),
    ).toContain(c.order.id);
    const prev = new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    expect((await list(`from=${prev}&to=${prev}`)).items.map((i) => i.id)).not.toContain(
      c.order.id,
    );
    expect((await list(`status=cancelled&q=${c.order.orderNumber}`)).items).toEqual([]);
    const page = await list('pageSize=2');
    expect(Object.keys(page).sort()).toEqual(['items', 'page', 'pageSize', 'total']);
    expect(page.items).toHaveLength(2);
    expect(errorOf(await b.get('/admin/orders?from=27-12-2026'))).toEqual({
      status: 422,
      code: 'VALIDATION_FAILED',
    });
    // Editors have no orders access.
    const editor = await admin('editor');
    expect(errorOf(await editor.b.get('/admin/orders'))).toEqual({
      status: 403,
      code: 'FORBIDDEN',
    });
    expect(errorOf(await editor.b.get(`/admin/orders/${c.order.id}`))).toEqual({
      status: 403,
      code: 'FORBIDDEN',
    });
  });

  it('detail: events with admin, payments, refunds; internal note staff only, never in customer APIs', async () => {
    const { b } = await admin('order_handler');
    const v = await variant(20);
    const c = await codOrder([{ variantId: v.id, quantity: 1 }]);
    const version = await versionOf(c.order.id);
    const noted = await b
      .put(`/admin/orders/${c.order.id}/note`, { version, internalNote: 'Fraud check: called OK' })
      .expect(200);
    expect(noted.body).toMatchObject({
      internalNote: 'Fraud check: called OK',
      phone: c.phone,
      customer: { id: c.userId },
      events: [{ status: 'pending', actorType: 'customer' }],
    });
    expect(noted.body).toHaveProperty('customerIp');
    // Stale version.
    expect(
      errorOf(await b.put(`/admin/orders/${c.order.id}/note`, { version, internalNote: 'x' })),
    ).toEqual({ status: 409, code: 'VERSION_CONFLICT' });
    const mine = await c.b.get(`/me/orders/${c.order.orderNumber}`).expect(200);
    expect(JSON.stringify(mine.body)).not.toContain('Fraud check');
    const list = await c.b.get('/me/orders').expect(200);
    expect(JSON.stringify(list.body)).not.toContain('Fraud check');
    expect(
      await prisma.auditLog.count({
        where: { entityId: c.order.id, action: 'order.note_updated' },
      }),
    ).toBe(1);
    await b.get(`/admin/orders/${randomUUID()}`).expect(404);
  });
});
