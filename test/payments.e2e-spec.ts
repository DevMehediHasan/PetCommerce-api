import { randomUUID } from 'node:crypto';

import type { NestExpressApplication } from '@nestjs/platform-express';
import { Redis } from 'ioredis';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { seedDemo } from '../prisma/seed/demo.js';
import type { CreateOrderResponse, Order, PaymentSession } from '../src/contract/types/index.js';
import { API_PREFIX, createApp } from '../src/bootstrap.js';
import type { PrismaClient } from '../src/generated/prisma/client.js';
import { MockGateway } from '../src/modules/payments/gateway/mock.gateway.js';
import { OrderExpiryService } from '../src/modules/orders/order-expiry.service.js';
import { type Browser, browser, newCustomer } from './helpers/customer.js';
import { createTestPrisma, truncateAll } from './helpers/db.js';
import { TEST_ORIGIN, testEnv } from './helpers/test-env.js';

const START = Date.parse('2026-12-24T06:00:00.000Z');
let nowMs = START;
const clock = { now: () => new Date(nowMs) };
const env = testEnv({ RATE_LIMIT_GLOBAL_PER_MINUTE: '100000' });

let prisma: PrismaClient;
let app: NestExpressApplication;
let redis: Redis;
let mock: MockGateway;

let phoneCounter = 0;
const newPhone = () => `0191${String(++phoneCounter).padStart(7, '0')}`;
const customer = () => newCustomer(app, newPhone());

let pool: Array<{ id: string; price: number }> = [];
let location: { divisionId: string; districtId: string; areaId: string };

async function variant(stock = 100) {
  const next = pool.shift();
  if (!next) throw new Error('variant pool exhausted');
  await prisma.productVariant.update({ where: { id: next.id }, data: { stock } });
  return next;
}
const stockOf = async (id: string) =>
  (await prisma.productVariant.findUniqueOrThrow({ where: { id } })).stock;

const server = () => request(app.getHttpServer());
const api = (path: string) => `/${API_PREFIX}${path}`;

async function onlineOrder(
  b: Browser,
  phone: string,
  options: {
    variantId?: string;
    quantity?: number;
    source?: 'cart' | 'buy_now';
    key?: string;
  } = {},
) {
  const variantId = options.variantId ?? (await variant()).id;
  const res = await b
    .post('/orders', {
      items: [{ variantId, quantity: options.quantity ?? 1 }],
      shippingAddress: {
        fullName: 'Rahim Uddin',
        phone,
        ...location,
        addressLine: 'House 1, Road 2',
      },
      paymentMethod: 'bkash',
      captchaToken: 'test',
      ...(options.source ? { source: options.source } : {}),
    })
    .set('Idempotency-Key', options.key ?? randomUUID())
    .expect(201);
  return { ...(res.body as CreateOrderResponse), variantId };
}

/** Delivers the gateway's signed IPN for the session's current state; asserts the status. */
async function ipn(sessionId: string, status = 200) {
  const res = await server()
    .post(api('/payments/ipn/mock'))
    .send((await mock.ipnBody(sessionId))!);
  expect(res.status).toBe(status);
  return res;
}

const returnFrom = (sessionId: string, extra = '') =>
  server().get(api(`/payments/return/mock?session=${encodeURIComponent(sessionId)}${extra}`));

const orderRow = (id: string) =>
  prisma.order.findUniqueOrThrow({ where: { id }, include: { statusEvents: true } });
const paymentRow = (sessionId: string) =>
  prisma.payment.findUniqueOrThrow({ where: { sessionId } });

const report = (name: string, value: unknown) => {
  if (process.env.ORDERS_REPORT) {
    process.stdout.write(`[payments] ${name}: ${JSON.stringify(value)}\n`);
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

  const area = await prisma.area.findFirstOrThrow({
    where: { shippingZone: 'inside_dhaka' },
    include: { district: true },
    orderBy: { name: 'asc' },
  });
  location = { divisionId: area.district.divisionId, districtId: area.districtId, areaId: area.id };
  pool = await prisma.$queryRaw<Array<{ id: string; price: number }>>`
    SELECT v.id, v.price FROM product_variants v JOIN products p ON p.id = v.product_id
    WHERE p.status = 'active' AND p.deleted_at IS NULL AND v.deleted_at IS NULL
      AND v.price BETWEEN 20000 AND 150000
    ORDER BY v.id`;
  await prisma.productVariant.updateMany({
    where: { id: { in: pool.map((v) => v.id) } },
    data: { stock: 100 },
  });
  // Only variants the shop actually sells (visible category etc.).
  const quote = await (
    await browser(app)
  )
    .post('/cart/quote', { items: pool.map((v) => ({ variantId: v.id, quantity: 1 })) })
    .expect(200);
  const ok = new Set(
    (quote.body as { items: Array<{ variantId: string; issue?: string }> }).items
      .filter((i) => !i.issue)
      .map((i) => i.variantId),
  );
  pool = pool.filter((v) => ok.has(v.id));
}, 120_000);

beforeEach(async () => {
  await redis.flushdb(); // rate-limit counters + mock gateway state of earlier tests
  nowMs = START;
});

afterAll(async () => {
  await app.close();
  await redis.quit();
  await prisma.$disconnect();
});

/* ─── Normal path ───────────────────────────────────────────────────────── */

describe('mock gateway page → return → settle', () => {
  it('pay: order paid + confirmed, cart lines removed, redirect with a fresh token', async () => {
    const { b, phone } = await customer();
    const v = await variant();
    await b.put('/me/cart', { lines: [{ variantId: v.id, quantity: 3 }] }).expect(200);
    const { order, payment, accessToken } = await onlineOrder(b, phone, {
      variantId: v.id,
      quantity: 2,
      source: 'cart',
    });
    expect(payment!.redirectUrl).toBe(api(`/payments/mock/${payment!.id}`));

    const page = await server().get(payment!.redirectUrl).expect(200);
    expect(page.headers['content-type']).toMatch(/text\/html/);
    expect(page.headers['content-security-policy']).toContain("default-src 'none'");
    expect(page.text).toContain(payment!.id);

    const submitted = await server()
      .post(payment!.redirectUrl)
      .type('form')
      .send({ outcome: 'success', skipIpn: 'on' })
      .expect(303);
    expect(submitted.headers.location).toBe(api(`/payments/return/mock?session=${payment!.id}`));

    const back = await server().get(submitted.headers.location!).expect(303);
    const target = new URL(back.headers.location!);
    expect(`${target.origin}${target.pathname}`).toBe(`${TEST_ORIGIN}/payment/success`);
    expect(back.headers['referrer-policy']).toBe('no-referrer');
    expect(back.headers['cache-control']).toBe('no-store');
    const token = target.searchParams.get('token')!;
    expect(token).not.toBe(accessToken);

    const opened = (await b.post('/orders/access', { accessToken: token }).expect(200))
      .body as Order;
    expect(opened).toMatchObject({
      id: order.id,
      status: 'confirmed',
      paymentStatus: 'paid',
      paymentDueAt: null,
    });
    expect(opened.statusHistory.at(-1)).toMatchObject({
      status: 'confirmed',
      note: 'Payment received',
    });
    const row = await paymentRow(payment!.id);
    expect(row).toMatchObject({
      status: 'paid',
      capturedAmount: order.total,
      capturedCurrency: 'BDT',
    });
    expect(row.gatewayTxnId).toMatch(/^MOCK/);
    expect((await b.get('/me/cart').expect(200)).body).toEqual([{ variantId: v.id, quantity: 1 }]);

    // The late IPN changes nothing.
    await ipn(payment!.id);
    const events = (await orderRow(order.id)).statusEvents.filter((e) => e.status === 'confirmed');
    expect(events).toHaveLength(1);
    expect((await b.get('/me/cart').expect(200)).body).toEqual([{ variantId: v.id, quantity: 1 }]);
  });

  it('page IPN path: the in-process signed IPN settles the order (return skipped)', async () => {
    const b = await browser(app);
    const { order, payment } = await onlineOrder(b, newPhone());
    const res = await server()
      .post(payment!.redirectUrl)
      .type('form')
      .send({ outcome: 'success', skipReturn: 'on' })
      .expect(200);
    expect(res.text).toContain('Return skipped');
    let status = '';
    for (let i = 0; i < 40 && status !== 'paid'; i++) {
      await new Promise((r) => setTimeout(r, 50));
      status = (await orderRow(order.id)).paymentStatus;
    }
    expect(status).toBe('paid');
  });

  it('fail → /payment/failed, order stays pending; retry → new session → pay', async () => {
    const b = await browser(app);
    const { order, payment, accessToken } = await onlineOrder(b, newPhone());
    await mock.complete(payment!.id, 'failed');
    const back = await returnFrom(payment!.id).expect(303);
    expect(back.headers.location).toMatch(new RegExp(`^${TEST_ORIGIN}/payment/failed\\?token=`));
    expect(await orderRow(order.id)).toMatchObject({ status: 'pending', paymentStatus: 'failed' });
    expect((await paymentRow(payment!.id)).status).toBe('failed');

    const retried = (await b.post('/payments/retry', { accessToken }).expect(200))
      .body as PaymentSession;
    expect(retried.id).not.toBe(payment!.id);
    expect(retried.redirectUrl).toBe(api(`/payments/mock/${retried.id}`));
    expect((await orderRow(order.id)).paymentStatus).toBe('pending');
    await mock.complete(retried.id, 'success');
    await ipn(retried.id);
    expect(await orderRow(order.id)).toMatchObject({ status: 'confirmed', paymentStatus: 'paid' });
  });

  it('cancel at the gateway → /payment/cancelled', async () => {
    const b = await browser(app);
    const { payment } = await onlineOrder(b, newPhone());
    await mock.complete(payment!.id, 'cancelled');
    const back = await returnFrom(payment!.id).expect(303);
    expect(back.headers.location).toMatch(new RegExp(`^${TEST_ORIGIN}/payment/cancelled\\?token=`));
    expect((await paymentRow(payment!.id)).status).toBe('cancelled');
  });
});

/* ─── Retry / pay ───────────────────────────────────────────────────────── */

describe('retry and pay', () => {
  it('pay opens a new session and supersedes the pending one', async () => {
    const { b, phone } = await customer();
    const { order, payment } = await onlineOrder(b, phone);
    const next = (await b.post(`/me/orders/${order.orderNumber}/pay`).expect(200))
      .body as PaymentSession;
    expect((await paymentRow(payment!.id)).status).toBe('cancelled');
    expect((await paymentRow(next.id)).status).toBe('pending');
    expect(next.expiresAt).toBe(new Date(START + 15 * 60_000).toISOString());
  });

  it('an older session paid at the gateway without IPN is found by the next retry → ALREADY_PAID', async () => {
    const { b, phone } = await customer();
    const { order, payment } = await onlineOrder(b, phone);
    const second = (await b.post(`/me/orders/${order.orderNumber}/pay`).expect(200))
      .body as PaymentSession;
    await mock.complete(payment!.id, 'success'); // customer paid in the old tab; IPN lost
    const res = await b.post(`/me/orders/${order.orderNumber}/pay`).expect(409);
    expect(res.body).toEqual({ code: 'ALREADY_PAID', message: 'This order is already paid.' });
    expect(await orderRow(order.id)).toMatchObject({ status: 'confirmed', paymentStatus: 'paid' });
    expect((await paymentRow(payment!.id)).status).toBe('paid');
    expect((await paymentRow(second.id)).status).toBe('cancelled');
  });

  it('retry still opens a session while the gateway verify is down', async () => {
    const { b, phone } = await customer();
    const { order } = await onlineOrder(b, phone);
    await mock.failNextVerifies(5);
    await b.post(`/me/orders/${order.orderNumber}/pay`).expect(200);
  });

  it('pay/retry rules: IDOR 404, COD, paid, cancelled, overdue, bad token', async () => {
    const owner = await customer();
    const other = await customer();
    const { order, accessToken } = await onlineOrder(owner.b, owner.phone);
    expect((await other.b.post(`/me/orders/${order.orderNumber}/pay`).expect(404)).body).toEqual({
      code: 'ORDER_NOT_FOUND',
      message: 'Order not found.',
    });
    expect(
      (await other.b.post('/payments/retry', { accessToken: 'nope' }).expect(404)).body,
    ).toEqual({ code: 'ORDER_NOT_FOUND', message: 'Order not found or the link has expired.' });

    nowMs = START + 31 * 60_000; // past the payment deadline, not yet swept
    expect((await owner.b.post('/payments/retry', { accessToken }).expect(409)).body.code).toBe(
      'ORDER_CANCELLED',
    );
    nowMs = START;

    const v = await variant();
    const cod = await owner.b
      .post('/orders', {
        items: [{ variantId: v.id, quantity: 1 }],
        shippingAddress: {
          fullName: 'Rahim Uddin',
          phone: owner.phone,
          ...location,
          addressLine: 'House 1, Road 2',
        },
        paymentMethod: 'cod',
        captchaToken: 'test',
      })
      .set('Idempotency-Key', randomUUID())
      .expect(201);
    const codNumber = (cod.body as CreateOrderResponse).order.orderNumber;
    expect((await owner.b.post(`/me/orders/${codNumber}/pay`).expect(409)).body).toEqual({
      code: 'PAYMENT_NOT_REQUIRED',
      message: 'This order is paid on delivery.',
    });
    await owner.b.post(`/me/orders/${codNumber}/cancel`).expect(200);

    const cancelled = await onlineOrder(owner.b, owner.phone);
    await owner.b.post(`/me/orders/${cancelled.order.orderNumber}/cancel`).expect(200);
    expect(
      (await owner.b.post(`/me/orders/${cancelled.order.orderNumber}/pay`).expect(409)).body,
    ).toEqual({
      code: 'ORDER_CANCELLED',
      message: 'This order was cancelled. Please place a new order.',
    });

    const paid = await onlineOrder(owner.b, owner.phone);
    await mock.complete(paid.payment!.id, 'success');
    await ipn(paid.payment!.id);
    expect(
      (await owner.b.post(`/me/orders/${paid.order.orderNumber}/pay`).expect(409)).body.code,
    ).toBe('ALREADY_PAID');
  });
});

/* ─── Untrusted callbacks ───────────────────────────────────────────────── */

describe('callbacks are only hints', () => {
  it('an older session failing does not mark the order failed; failed → paid allowed; paid never goes back', async () => {
    const { b, phone } = await customer();
    const { order, payment } = await onlineOrder(b, phone);
    const second = (await b.post(`/me/orders/${order.orderNumber}/pay`).expect(200))
      .body as PaymentSession;
    await mock.complete(payment!.id, 'failed');
    await ipn(payment!.id);
    expect((await paymentRow(payment!.id)).status).toBe('failed');
    expect((await orderRow(order.id)).paymentStatus).toBe('pending'); // second is still payable

    await mock.forceState(payment!.id, {
      amount: order.total,
      currency: 'BDT',
      status: 'paid',
      txnId: 'MOCKLATEPAID1',
      paidAt: new Date(START).toISOString(),
    });
    await ipn(payment!.id);
    expect((await paymentRow(payment!.id)).status).toBe('paid');
    expect(await orderRow(order.id)).toMatchObject({ status: 'confirmed', paymentStatus: 'paid' });
    expect((await paymentRow(second.id)).status).toBe('cancelled');

    await mock.forceState(payment!.id, { amount: order.total, currency: 'BDT', status: 'failed' });
    await ipn(payment!.id);
    expect((await paymentRow(payment!.id)).status).toBe('paid');
    expect((await orderRow(order.id)).paymentStatus).toBe('paid');
  });

  it("another order's gateway transaction id never pays this order (manual review)", async () => {
    const first = await onlineOrder(await browser(app), newPhone());
    await mock.complete(first.payment!.id, 'success', { txnId: 'MOCKSHARED01' });
    await ipn(first.payment!.id);
    const second = await onlineOrder(await browser(app), newPhone());
    await mock.complete(second.payment!.id, 'success', { txnId: 'MOCKSHARED01' });
    await ipn(second.payment!.id);
    expect(await paymentRow(second.payment!.id)).toMatchObject({
      status: 'pending',
      reviewReason: 'txn_conflict',
    });
    expect((await orderRow(second.order.id)).paymentStatus).not.toBe('paid');
    expect((await orderRow(first.order.id)).paymentStatus).toBe('paid');
  });

  it('amount mismatch: not paid, payment failed + review (refund in B4b-2)', async () => {
    const { order, payment } = await onlineOrder(await browser(app), newPhone());
    await mock.complete(payment!.id, 'success', { amount: order.total - 100 });
    await ipn(payment!.id);
    expect(await paymentRow(payment!.id)).toMatchObject({
      status: 'failed',
      reviewReason: 'amount_mismatch',
      capturedAmount: order.total - 100,
    });
    expect((await orderRow(order.id)).paymentStatus).toBe('failed');
  });

  it('IPN with a bad signature: 400, stored as invalid, nothing changes', async () => {
    const { order, payment } = await onlineOrder(await browser(app), newPhone());
    await mock.complete(payment!.id, 'success');
    const body = { ...(await mock.ipnBody(payment!.id))!, signature: 'ab'.repeat(32) };
    const res = await server().post(api('/payments/ipn/mock')).send(body).expect(400);
    expect(res.body).toEqual({ code: 'PAYMENT_SIGNATURE_INVALID', message: 'Invalid signature.' });
    const events = await prisma.paymentEvent.findMany({
      where: { paymentId: (await paymentRow(payment!.id)).id, eventType: 'ipn' },
    });
    expect(events.map((e) => e.signatureValid)).toEqual([false]);
    expect((await orderRow(order.id)).paymentStatus).toBe('pending');
    await server().post(api('/payments/ipn/nope')).send(body).expect(404);
  });

  it('IPN while verify is down → 503 (gateway retries); the retried IPN settles', async () => {
    const { order, payment } = await onlineOrder(await browser(app), newPhone());
    await mock.complete(payment!.id, 'success');
    await mock.failNextVerifies(1);
    const res = await ipn(payment!.id, 503);
    expect(res.body.code).toBe('SERVICE_UNAVAILABLE');
    expect((await orderRow(order.id)).paymentStatus).toBe('pending');
    await ipn(payment!.id);
    expect((await orderRow(order.id)).paymentStatus).toBe('paid');
  });

  it('return while verify is down → /payment/processing (with token); IPN settles later', async () => {
    const { order, payment } = await onlineOrder(await browser(app), newPhone());
    await mock.complete(payment!.id, 'success');
    await mock.failNextVerifies(1);
    const back = await returnFrom(payment!.id).expect(303);
    expect(back.headers.location).toMatch(
      new RegExp(`^${TEST_ORIGIN}/payment/processing\\?token=`),
    );
    expect((await orderRow(order.id)).paymentStatus).toBe('pending');
    await ipn(payment!.id);
    expect((await orderRow(order.id)).paymentStatus).toBe('paid');
  });

  it('return more than 1 hour after the session opened: redirect without a token', async () => {
    const { payment } = await onlineOrder(await browser(app), newPhone());
    await mock.complete(payment!.id, 'success');
    nowMs = START + 61 * 60_000;
    const back = await returnFrom(payment!.id).expect(303);
    expect(back.headers.location).toBe(`${TEST_ORIGIN}/payment/success`);
  });

  it('no open redirect: request parameters never choose the destination', async () => {
    const { payment } = await onlineOrder(await browser(app), newPhone());
    await mock.complete(payment!.id, 'cancelled');
    const evil = '&next=https://evil.test&redirect=//evil.test&returnUrl=https://evil.test';
    const back = await returnFrom(payment!.id, evil).expect(303);
    expect(back.headers.location!.startsWith(`${TEST_ORIGIN}/payment/cancelled`)).toBe(true);
    const unknown = await returnFrom('pay_unknown', evil).expect(303);
    expect(unknown.headers.location).toBe(`${TEST_ORIGIN}/payment/failed`);
    const posted = await server()
      .post(api('/payments/return/mock'))
      .type('form')
      .send({ session: payment!.id, next: 'https://evil.test' })
      .expect(303);
    expect(posted.headers.location!.startsWith(`${TEST_ORIGIN}/payment/`)).toBe(true);
  });

  it('gateway down at order create: order kept (201), customer sent to the failed page; replay and retry work', async () => {
    const b = await browser(app);
    const phone = newPhone();
    const v = await variant();
    const key = randomUUID();
    await mock.failNextCreates(2);
    const first = await onlineOrder(b, phone, { variantId: v.id, key });
    expect(first.payment!.redirectUrl).toBe(
      `${TEST_ORIGIN}/payment/failed?token=${first.accessToken}`,
    );
    expect(first.order).toMatchObject({ status: 'pending', paymentStatus: 'failed' });
    expect(await stockOf(v.id)).toBe(99);
    expect((await paymentRow(first.payment!.id)).status).toBe('failed');

    const replay = await onlineOrder(b, phone, { variantId: v.id, key });
    expect(replay.order.id).toBe(first.order.id);
    expect(replay.payment!.redirectUrl).toBe(
      `${TEST_ORIGIN}/payment/failed?token=${replay.accessToken}`,
    );
    expect(await stockOf(v.id)).toBe(99);

    const retried = (
      await b.post('/payments/retry', { accessToken: first.accessToken }).expect(200)
    ).body as PaymentSession;
    expect(retried.redirectUrl).toBe(api(`/payments/mock/${retried.id}`));
    await mock.complete(retried.id, 'success');
    await ipn(retried.id);
    expect((await orderRow(first.order.id)).paymentStatus).toBe('paid');
  });

  it('gateway down on retry: 503, the order is unchanged', async () => {
    const { b, phone } = await customer();
    const { order } = await onlineOrder(b, phone);
    await mock.failNextCreates(1);
    const res = await b.post(`/me/orders/${order.orderNumber}/pay`).expect(503);
    expect(res.body.code).toBe('SERVICE_UNAVAILABLE');
    expect(await orderRow(order.id)).toMatchObject({ status: 'pending', paymentStatus: 'failed' });
  });

  it('late payment (order already expired): money recorded for review, order untouched', async () => {
    const { order, payment, variantId } = await onlineOrder(await browser(app), newPhone());
    nowMs = START + 33 * 60_000;
    await app.get(OrderExpiryService).expire(order.id);
    expect(await stockOf(variantId)).toBe(100);
    await mock.complete(payment!.id, 'success');
    await ipn(payment!.id);
    expect(await paymentRow(payment!.id)).toMatchObject({
      status: 'paid',
      reviewReason: 'late_payment',
    });
    expect(await orderRow(order.id)).toMatchObject({
      status: 'cancelled',
      paymentStatus: 'failed',
    });
    expect(await stockOf(variantId)).toBe(100);
  });

  it('mock page: unknown session 404; completed session 410', async () => {
    await server().get(api('/payments/mock/pay_nope')).expect(404);
    const { payment } = await onlineOrder(await browser(app), newPhone());
    await mock.complete(payment!.id, 'failed');
    await server()
      .get(api(`/payments/mock/${payment!.id}`))
      .expect(410);
  });
});

/* ─── Races ─────────────────────────────────────────────────────────────── */

describe('payment races', () => {
  it('one session: IPN ×10 + return ×5 in parallel → settled exactly once', async () => {
    const { b, phone } = await customer();
    const v = await variant();
    await b.put('/me/cart', { lines: [{ variantId: v.id, quantity: 3 }] }).expect(200);
    const { order, payment } = await onlineOrder(b, phone, {
      variantId: v.id,
      quantity: 2,
      source: 'cart',
    });
    await mock.complete(payment!.id, 'success');
    const body = (await mock.ipnBody(payment!.id))!;
    const responses = await Promise.all([
      ...Array.from({ length: 10 }, () => server().post(api('/payments/ipn/mock')).send(body)),
      ...Array.from({ length: 5 }, () => returnFrom(payment!.id)),
    ]);
    const ipnStatuses = responses.slice(0, 10).map((r) => r.status);
    const returns = responses.slice(10).map((r) => new URL(r.headers.location!).pathname);
    expect(ipnStatuses.every((s) => s === 200)).toBe(true);
    expect(returns.every((p) => p === '/payment/success')).toBe(true);
    const row = await orderRow(order.id);
    expect(row).toMatchObject({ status: 'confirmed', paymentStatus: 'paid' });
    expect(row.statusEvents.filter((e) => e.status === 'confirmed')).toHaveLength(1);
    expect(await prisma.payment.count({ where: { orderId: order.id, status: 'paid' } })).toBe(1);
    expect((await b.get('/me/cart').expect(200)).body).toEqual([{ variantId: v.id, quantity: 1 }]);
    report('IPN×10 + return×5', { ipn: ipnStatuses, returns });
  });

  it('two sessions paid in parallel → order paid once, the second payment kept for review', async () => {
    const { b, phone } = await customer();
    const { order, payment } = await onlineOrder(b, phone);
    const second = (await b.post(`/me/orders/${order.orderNumber}/pay`).expect(200))
      .body as PaymentSession;
    await mock.complete(payment!.id, 'success');
    await mock.complete(second.id, 'success');
    const a = (await mock.ipnBody(payment!.id))!;
    const c = (await mock.ipnBody(second.id))!;
    const responses = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        server()
          .post(api('/payments/ipn/mock'))
          .send(i % 2 ? a : c),
      ),
    );
    expect(responses.every((r) => r.status === 200)).toBe(true);
    const row = await orderRow(order.id);
    expect(row.statusEvents.filter((e) => e.status === 'confirmed')).toHaveLength(1);
    const payments = await prisma.payment.findMany({ where: { orderId: order.id } });
    expect(payments.map((p) => p.status).sort()).toEqual(['paid', 'paid']);
    expect(payments.filter((p) => p.reviewReason === 'duplicate_payment')).toHaveLength(1);
    report(
      'two sessions paid',
      payments.map((p) => [p.status, p.reviewReason]),
    );
  });

  it('settle vs customer cancel in parallel: exactly one wins, stock consistent', async () => {
    const outcomes: string[] = [];
    for (let round = 0; round < 6; round++) {
      const { b, phone } = await customer();
      const { order, payment, variantId } = await onlineOrder(b, phone);
      await mock.complete(payment!.id, 'success');
      const body = (await mock.ipnBody(payment!.id))!;
      // The cancel starts 0–25 ms after the IPN, so either side wins in some rounds.
      const [ipnRes, cancelRes] = await Promise.all([
        server().post(api('/payments/ipn/mock')).send(body),
        new Promise((r) => setTimeout(r, round * 5)).then(() =>
          b.post(`/me/orders/${order.orderNumber}/cancel`),
        ),
      ]);
      expect(ipnRes.status).toBe(200);
      const row = await orderRow(order.id);
      const pay = await paymentRow(payment!.id);
      if (cancelRes.status === 200) {
        expect(row.status).toBe('cancelled');
        expect(pay).toMatchObject({ status: 'paid', reviewReason: 'late_payment' });
        expect(await stockOf(variantId)).toBe(100);
        outcomes.push('cancel won');
      } else {
        expect(cancelRes.status).toBe(409);
        expect(row).toMatchObject({ status: 'confirmed', paymentStatus: 'paid' });
        expect(await stockOf(variantId)).toBe(99);
        outcomes.push('settle won');
      }
    }
    report('settle vs cancel ×6', outcomes);
  });
});
