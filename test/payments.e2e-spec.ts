import { randomUUID } from 'node:crypto';

import type { NestExpressApplication } from '@nestjs/platform-express';
import { Redis } from 'ioredis';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { seedDemo } from '../prisma/seed/demo.js';
import type { CreateOrderResponse, Order, PaymentSession } from '../src/contract/types/index.js';
import { API_PREFIX, createApp } from '../src/bootstrap.js';
import type { PrismaClient } from '../src/generated/prisma/client.js';
import { recomputeProductAggregates } from '../src/modules/catalog/product-aggregates.js';
import { MockGateway } from '../src/modules/payments/gateway/mock.gateway.js';
import { PaymentExpiryService } from '../src/modules/payments/payment-expiry.service.js';
import { PaymentSettlementService } from '../src/modules/payments/payment-settlement.service.js';
import { PaymentReconciliationService } from '../src/modules/payments/payment-reconciliation.service.js';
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

interface OrderOptions {
  variantId?: string;
  quantity?: number;
  items?: Array<{ variantId: string; quantity: number }>;
  couponCode?: string;
  source?: 'cart' | 'buy_now';
  key?: string;
}

/** Places an online (bKash) order; the response is not checked. */
function placeOnline(b: Browser, phone: string, variantId: string, options: OrderOptions = {}) {
  return b
    .post('/orders', {
      items: options.items ?? [{ variantId, quantity: options.quantity ?? 1 }],
      shippingAddress: {
        fullName: 'Rahim Uddin',
        phone,
        ...location,
        addressLine: 'House 1, Road 2',
      },
      paymentMethod: 'bkash',
      captchaToken: 'test',
      ...(options.source ? { source: options.source } : {}),
      ...(options.couponCode ? { couponCode: options.couponCode } : {}),
    })
    .set('Idempotency-Key', options.key ?? randomUUID());
}

async function onlineOrder(b: Browser, phone: string, options: OrderOptions = {}) {
  const variantId = options.variantId ?? options.items?.[0]?.variantId ?? (await variant()).id;
  const res = await placeOnline(b, phone, variantId, options).expect(201);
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
  prisma.order.findUniqueOrThrow({
    where: { id },
    include: { statusEvents: { orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] } },
  });
const paymentRow = (sessionId: string) =>
  prisma.payment.findUniqueOrThrow({ where: { sessionId } });

const refundsOf = (orderId: string) =>
  prisma.refund.findMany({ where: { orderId }, orderBy: { createdAt: 'asc' } });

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
      AND v.price BETWEEN 5000 AND 500000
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

  it('amount mismatch: not paid, payment failed, one pending refund of the captured amount', async () => {
    const { order, payment } = await onlineOrder(await browser(app), newPhone());
    await mock.complete(payment!.id, 'success', { amount: order.total - 100 });
    await ipn(payment!.id);
    await ipn(payment!.id); // a repeated IPN adds nothing
    const pay = await paymentRow(payment!.id);
    expect(pay).toMatchObject({
      status: 'failed',
      reviewReason: null,
      capturedAmount: order.total - 100,
    });
    const refunds = await refundsOf(order.id);
    expect(refunds).toHaveLength(1);
    expect(refunds[0]).toMatchObject({
      paymentId: pay.id,
      amount: pay.capturedAmount,
      status: 'pending',
      reason: 'amount_mismatch',
    });
    expect((await orderRow(order.id)).paymentStatus).toBe('failed');
    const back = await returnFrom(payment!.id).expect(303);
    expect(new URL(back.headers.location!).pathname).toBe('/payment/failed');
  });

  it('currency mismatch: not paid, manual review only, no refund row', async () => {
    const { order, payment } = await onlineOrder(await browser(app), newPhone());
    await mock.complete(payment!.id, 'success', { currency: 'USD' });
    await ipn(payment!.id);
    expect(await paymentRow(payment!.id)).toMatchObject({
      status: 'pending',
      reviewReason: 'currency_mismatch',
    });
    expect(await refundsOf(order.id)).toEqual([]);
    expect((await orderRow(order.id)).paymentStatus).toBe('pending');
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

  it('late payment within 24 h of expiry, stock still there: order revived, no refund', async () => {
    const { order, payment, variantId } = await onlineOrder(await browser(app), newPhone());
    nowMs = START + 33 * 60_000;
    expect(await app.get(PaymentExpiryService).expire(order.id)).toBe('expired');
    expect(await stockOf(variantId)).toBe(100);
    await mock.complete(payment!.id, 'success');
    await ipn(payment!.id);
    const row = await orderRow(order.id);
    expect(row).toMatchObject({
      status: 'confirmed',
      paymentStatus: 'paid',
      cancelledAt: null,
      cancelledReason: null,
    });
    expect(row.statusEvents.map((e) => e.status)).toEqual(['pending', 'cancelled', 'confirmed']);
    expect(await stockOf(variantId)).toBe(99);
    expect(await refundsOf(order.id)).toEqual([]);
    const moves = await prisma.inventoryMovement.findMany({
      where: { orderId: order.id },
      orderBy: { createdAt: 'asc' },
    });
    expect(moves.map((m) => [m.reason, m.delta])).toEqual([
      ['order_placed', -1],
      ['payment_expired', 1],
      ['payment_revived', -1],
    ]);
  });

  it('in_stock flips on the last unit: order, expiry and revive each write one revalidation row', async () => {
    // A product whose only stock is one unit of one variant.
    const v = await variant(1);
    const { productId } = await prisma.productVariant.findUniqueOrThrow({ where: { id: v.id } });
    const siblings = await prisma.productVariant.findMany({
      where: { productId, id: { not: v.id } },
      select: { id: true },
    });
    pool = pool.filter((p) => !siblings.some((s) => s.id === p.id));
    await prisma.productVariant.updateMany({
      where: { id: { in: siblings.map((s) => s.id) } },
      data: { stock: 0 },
    });
    await recomputeProductAggregates(prisma, [productId]);
    const { slug } = await prisma.product.findUniqueOrThrow({ where: { id: productId } });
    await prisma.revalidationOutbox.deleteMany();
    const rows = async () =>
      (await prisma.revalidationOutbox.findMany()).filter((r) => r.tags.includes(`product:${slug}`))
        .length;

    const { order, payment } = await onlineOrder(await browser(app), newPhone(), {
      variantId: v.id,
    });
    expect(await rows()).toBe(1);
    nowMs = START + 33 * 60_000;
    expect(await app.get(PaymentExpiryService).expire(order.id)).toBe('expired');
    expect(await rows()).toBe(2);
    await mock.complete(payment!.id, 'success');
    await ipn(payment!.id);
    expect((await orderRow(order.id)).status).toBe('confirmed');
    expect(await stockOf(v.id)).toBe(0);
    expect(await rows()).toBe(3);
    expect(await prisma.revalidationOutbox.count()).toBe(3);
  });

  it('late payment more than 24 h after expiry: order stays cancelled, "paid", one refund', async () => {
    const { order, payment, variantId } = await onlineOrder(await browser(app), newPhone());
    nowMs = START + 33 * 60_000;
    await app.get(PaymentExpiryService).expire(order.id);
    nowMs += 24 * 3600_000 + 60_000;
    await mock.complete(payment!.id, 'success');
    await ipn(payment!.id);
    expect(await orderRow(order.id)).toMatchObject({ status: 'cancelled', paymentStatus: 'paid' });
    expect(await stockOf(variantId)).toBe(100);
    const pay = await paymentRow(payment!.id);
    expect(pay).toMatchObject({ status: 'paid', reviewReason: null });
    expect(await refundsOf(order.id)).toMatchObject([
      { paymentId: pay.id, amount: order.total, status: 'pending', reason: 'late_payment' },
    ]);
    const back = await returnFrom(payment!.id).expect(303);
    expect(new URL(back.headers.location!).pathname).toBe('/payment/processing');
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

  it('two sessions paid in parallel → order paid once, exactly one refund of the second', async () => {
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
    expect(payments.every((p) => p.reviewReason === null)).toBe(true);
    const refunds = await refundsOf(order.id);
    expect(refunds).toHaveLength(1);
    const refunded = payments.find((p) => p.id === refunds[0]!.paymentId)!;
    expect(refunds[0]).toMatchObject({
      reason: 'duplicate_payment',
      status: 'pending',
      amount: refunded.capturedAmount,
    });
    expect(refunded.capturedAmount).toBe(order.total);
    expect(row.paymentStatus).toBe('paid');
    report(
      'two sessions paid',
      refunds.map((r) => [r.reason, r.amount]),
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
        // A customer cancel is never revived: the money goes back.
        expect(row).toMatchObject({ status: 'cancelled', paymentStatus: 'paid' });
        expect(pay).toMatchObject({ status: 'paid', reviewReason: null });
        expect(await refundsOf(order.id)).toMatchObject([
          { reason: 'late_payment', amount: order.total, status: 'pending' },
        ]);
        expect(await stockOf(variantId)).toBe(100);
        outcomes.push('cancel won');
      } else {
        expect(cancelRes.status).toBe(409);
        expect(row).toMatchObject({ status: 'confirmed', paymentStatus: 'paid' });
        expect(await refundsOf(order.id)).toEqual([]);
        expect(await stockOf(variantId)).toBe(99);
        outcomes.push('settle won');
      }
    }
    report('settle vs cancel ×6', outcomes);
  });
});

/* ─── Expiry verification, reconciliation, late payments, refunds ──────── */

describe('expiry, reconciliation and late payments', () => {
  const DUE = START + 30 * 60_000;
  const expiry = () => app.get(PaymentExpiryService);
  const reconcile = () => app.get(PaymentReconciliationService);
  const movesOf = (orderId: string) =>
    prisma.inventoryMovement.findMany({ where: { orderId }, orderBy: { createdAt: 'asc' } });
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('settle vs expire in parallel, many rounds: a paid order is never released', async () => {
    const outcomes: string[] = [];
    const shared = await variant(100);
    for (let round = 0; round < 10; round++) {
      nowMs = START;
      const { order, payment, variantId } = await onlineOrder(await browser(app), newPhone(), {
        variantId: shared.id,
      });
      nowMs = DUE + 5 * 60_000;
      const [expired] = await Promise.all([
        expiry().expire(order.id),
        sleep(round * 3).then(async () => {
          await mock.complete(payment!.id, 'success');
          await ipn(payment!.id);
        }),
      ]);
      const row = await orderRow(order.id);
      // Whoever ran first: the money is kept, the order is live, the unit is taken once.
      expect(row).toMatchObject({ status: 'confirmed', paymentStatus: 'paid' });
      expect(await stockOf(variantId)).toBe(99 - round);
      expect(await refundsOf(order.id)).toEqual([]);
      expect((await movesOf(order.id)).reduce((sum, m) => sum + m.delta, 0)).toBe(-1);
      outcomes.push(
        `${expired}${row.statusEvents.some((e) => e.status === 'cancelled') ? '+revived' : ''}`,
      );
    }
    report('settle vs expire ×10', outcomes);
  });

  it('paid at the gateway BEFORE expiry starts, no IPN/return, settle in parallel ×10: never released', async () => {
    const shared = await variant(100);
    const outcomes: string[] = [];
    for (let round = 0; round < 10; round++) {
      nowMs = START;
      const { order, payment } = await onlineOrder(await browser(app), newPhone(), {
        variantId: shared.id,
      });
      await mock.complete(payment!.id, 'success'); // paid; the IPN never arrives
      nowMs = DUE + 5 * 60_000;
      const [expired, settled] = await Promise.all([
        expiry().expire(order.id),
        sleep(round % 5).then(() =>
          app.get(PaymentSettlementService).settle(payment!.id, 'reconcile'),
        ),
      ]);
      const row = await orderRow(order.id);
      const moves = await movesOf(order.id);
      expect(row).toMatchObject({ status: 'confirmed', paymentStatus: 'paid' });
      expect(row.statusEvents.map((e) => e.status)).toEqual(['pending', 'confirmed']);
      expect(moves.filter((m) => m.reason === 'payment_expired')).toEqual([]);
      expect(moves.filter((m) => m.reason === 'payment_revived')).toEqual([]);
      expect(expired).toBe('paid');
      expect(await refundsOf(order.id)).toEqual([]);
      expect(await stockOf(shared.id)).toBe(99 - round);
      outcomes.push(`${expired}/${settled.kind}`);
    }
    report('paid before expiry ×10', outcomes);
  });

  it('gateway down: not expired before due + 2 h; expired after; reconciliation then revives or refunds', async () => {
    const a = await onlineOrder(await browser(app), newPhone());
    const scarce = await variant(1);
    const bOrder = await onlineOrder(await browser(app), newPhone(), { variantId: scarce.id });
    await mock.failNextVerifies(1000);

    nowMs = DUE + 60 * 60_000;
    expect(await expiry().expire(a.order.id)).toBe('gateway_unavailable');
    await expiry().sweep(); // other tests' overdue orders are swept too; these two stay
    expect(await orderRow(a.order.id)).toMatchObject({ status: 'pending' });
    expect(await stockOf(a.variantId)).toBe(99);

    nowMs = DUE + 2 * 3600_000 + 60_000;
    expect(await orderRow(bOrder.order.id)).toMatchObject({ status: 'pending' });
    expect(await expiry().sweep()).toBeGreaterThanOrEqual(2);
    expect(await orderRow(a.order.id)).toMatchObject({
      status: 'cancelled',
      cancelledReason: 'payment_expired',
    });
    expect(await stockOf(a.variantId)).toBe(100);
    expect(await stockOf(scarce.id)).toBe(1);
    // Someone else buys the scarce unit before the late money is found.
    await onlineOrder(await browser(app), newPhone(), { variantId: scarce.id });

    // Both customers had in fact paid; the IPNs were lost.
    await mock.failNextVerifies(0);
    await mock.complete(a.payment!.id, 'success');
    await mock.complete(bOrder.payment!.id, 'success');
    const run = await reconcile().run();
    expect(run.unavailable).toBe(0);
    expect(await orderRow(a.order.id)).toMatchObject({
      status: 'confirmed',
      paymentStatus: 'paid',
    });
    expect(await stockOf(a.variantId)).toBe(99);
    expect(await refundsOf(a.order.id)).toEqual([]);
    expect(await orderRow(bOrder.order.id)).toMatchObject({
      status: 'cancelled',
      paymentStatus: 'paid',
    });
    expect(await refundsOf(bOrder.order.id)).toMatchObject([
      { reason: 'late_payment', amount: bOrder.order.total, status: 'pending' },
    ]);
    expect(await stockOf(scarce.id)).toBe(0);
    report('hard limit + reconcile', run);
  });

  it('old session paid after a retry, no IPN, no further retry: reconciliation settles it', async () => {
    const { b, phone } = await customer();
    const { order, payment } = await onlineOrder(b, phone);
    const second = (await b.post(`/me/orders/${order.orderNumber}/pay`).expect(200))
      .body as PaymentSession;
    expect((await paymentRow(payment!.id)).status).toBe('cancelled');
    await mock.complete(payment!.id, 'success');
    nowMs = START + 11 * 60_000;
    const run = await reconcile().run();
    expect(run.settled.paid).toBe(1);
    expect(await orderRow(order.id)).toMatchObject({ status: 'confirmed', paymentStatus: 'paid' });
    expect(await paymentRow(payment!.id)).toMatchObject({ status: 'paid' });
    expect((await paymentRow(payment!.id)).gatewayFinalAt).not.toBeNull();
    expect((await paymentRow(second.id)).status).toBe('cancelled');
    expect(await refundsOf(order.id)).toEqual([]);
    // The next run checks only the session the settle cancelled (gateway: pending); then
    // nothing is due again for 10 minutes.
    expect(await reconcile().run()).toMatchObject({ checked: 1, settled: { pending: 1 } });
    expect((await reconcile().run()).checked).toBe(0);
    const row = await orderRow(order.id);
    expect(row.statusEvents.filter((e) => e.status === 'confirmed')).toHaveLength(1);
  });

  it('late payment ×10 in parallel (IPN, return, reconcile): revived once or refunded once', async () => {
    const summary: Record<string, unknown> = {};
    for (const late of ['revive', 'refund'] as const) {
      nowMs = START;
      const { order, payment, variantId } = await onlineOrder(await browser(app), newPhone());
      nowMs = DUE + 5 * 60_000;
      expect(await expiry().expire(order.id)).toBe('expired');
      if (late === 'refund') nowMs += 24 * 3600_000;
      await mock.complete(payment!.id, 'success');
      nowMs += 11 * 60_000;
      const body = (await mock.ipnBody(payment!.id))!;
      const results = await Promise.all([
        ...Array.from({ length: 6 }, () => server().post(api('/payments/ipn/mock')).send(body)),
        ...Array.from({ length: 2 }, () => returnFrom(payment!.id)),
        reconcile().run(),
        reconcile().run(),
      ]);
      expect(results.slice(0, 6).map((r) => (r as { status: number }).status)).toEqual(
        Array(6).fill(200),
      );
      const row = await orderRow(order.id);
      const moves = await movesOf(order.id);
      const refunds = await refundsOf(order.id);
      if (late === 'revive') {
        expect(row).toMatchObject({ status: 'confirmed', paymentStatus: 'paid' });
        expect(row.statusEvents.filter((e) => e.status === 'confirmed')).toHaveLength(1);
        expect(moves.filter((m) => m.reason === 'payment_revived')).toHaveLength(1);
        expect(await stockOf(variantId)).toBe(99);
        expect(refunds).toEqual([]);
      } else {
        expect(row).toMatchObject({ status: 'cancelled', paymentStatus: 'paid' });
        expect(moves.filter((m) => m.reason === 'payment_revived')).toHaveLength(0);
        expect(await stockOf(variantId)).toBe(100);
        expect(refunds).toMatchObject([{ reason: 'late_payment', amount: order.total }]);
      }
      summary[late] = {
        stock: await stockOf(variantId),
        revivedMoves: moves.filter((m) => m.reason === 'payment_revived').length,
        refunds: refunds.length,
      };
    }
    report('late payment ×10', summary);
  });

  it('revive vs a new order on the last unit: never oversold', async () => {
    const outcomes: string[] = [];
    for (let round = 0; round < 8; round++) {
      nowMs = START;
      const v = await variant(1);
      const a = await onlineOrder(await browser(app), newPhone(), { variantId: v.id });
      nowMs = DUE + 5 * 60_000;
      await expiry().expire(a.order.id);
      expect(await stockOf(v.id)).toBe(1);
      await mock.complete(a.payment!.id, 'success');
      const body = (await mock.ipnBody(a.payment!.id))!;
      // Alternate which side gets a head start, so both outcomes occur.
      const ipnDelay = round % 2 ? 0 : 10 + round * 5;
      const orderDelay = round % 2 ? 40 + round * 5 : 0;
      const shopper = await browser(app);
      const [ipnRes, other] = await Promise.all([
        sleep(ipnDelay).then(() => server().post(api('/payments/ipn/mock')).send(body)),
        sleep(orderDelay).then(() => placeOnline(shopper, newPhone(), v.id)),
      ]);
      expect(ipnRes.status).toBe(200);
      const revived = (await orderRow(a.order.id)).status === 'confirmed';
      const refunds = await refundsOf(a.order.id);
      expect(await stockOf(v.id)).toBe(0);
      if (revived) {
        expect(other.status).toBe(409);
        expect(other.body.code).toBe('CART_CHANGED');
        expect(refunds).toEqual([]);
        outcomes.push('revive won');
      } else {
        expect(other.status).toBe(201);
        expect(refunds).toMatchObject([{ reason: 'late_payment' }]);
        outcomes.push('new order won');
      }
    }
    expect(new Set(outcomes).size).toBe(2);
    report('revive vs new order ×8', outcomes);
  });

  it('revive where one item has no stock left: full rollback, one refund', async () => {
    const plenty = await variant(100);
    const scarce = await variant(1);
    const items = [
      { variantId: plenty.id, quantity: 2 },
      { variantId: scarce.id, quantity: 1 },
    ];
    const a = await onlineOrder(await browser(app), newPhone(), { items });
    nowMs = DUE + 5 * 60_000;
    await expiry().expire(a.order.id);
    await onlineOrder(await browser(app), newPhone(), { variantId: scarce.id });
    await mock.complete(a.payment!.id, 'success');
    await ipn(a.payment!.id);
    expect(await orderRow(a.order.id)).toMatchObject({
      status: 'cancelled',
      paymentStatus: 'paid',
    });
    expect(await stockOf(plenty.id)).toBe(100);
    expect(await stockOf(scarce.id)).toBe(0);
    expect((await movesOf(a.order.id)).filter((m) => m.reason === 'payment_revived')).toEqual([]);
    expect(await refundsOf(a.order.id)).toMatchObject([
      { reason: 'late_payment', amount: a.order.total, status: 'pending' },
    ]);
  });

  it('revive where the coupon limit is used up: stock back, coupon untouched, one refund', async () => {
    const coupon = await prisma.coupon.create({
      data: {
        code: 'REVIVEONE',
        description: 'test',
        type: 'fixed',
        value: 1000,
        startsAt: new Date(START - 86_400_000),
        usageLimit: 1,
      },
    });
    const a = await onlineOrder(await browser(app), newPhone(), { couponCode: 'REVIVEONE' });
    expect(a.order.discount).toBe(1000);
    nowMs = DUE + 5 * 60_000;
    await expiry().expire(a.order.id);
    expect((await prisma.coupon.findUniqueOrThrow({ where: { id: coupon.id } })).usedCount).toBe(0);
    const b = await onlineOrder(await browser(app), newPhone(), { couponCode: 'REVIVEONE' });
    await mock.complete(a.payment!.id, 'success');
    await ipn(a.payment!.id);
    expect(await orderRow(a.order.id)).toMatchObject({
      status: 'cancelled',
      paymentStatus: 'paid',
    });
    expect(await stockOf(a.variantId)).toBe(100);
    expect((await prisma.coupon.findUniqueOrThrow({ where: { id: coupon.id } })).usedCount).toBe(1);
    const redemptions = await prisma.couponRedemption.findMany({ where: { couponId: coupon.id } });
    expect(redemptions.map((r) => r.orderId)).toEqual([b.order.id]);
    expect(await refundsOf(a.order.id)).toMatchObject([
      { reason: 'late_payment', amount: a.order.total },
    ]);
  });

  it('two reconciliation runs at the same time: each session handled once', async () => {
    const orders = [];
    for (let i = 0; i < 4; i++) {
      const { b, phone } = await customer();
      const placed = await onlineOrder(b, phone);
      await b.post(`/me/orders/${placed.order.orderNumber}/pay`).expect(200);
      await mock.complete(placed.payment!.id, 'success');
      orders.push(placed);
    }
    nowMs = START + 11 * 60_000;
    const runs = await Promise.all([reconcile().run(), reconcile().run()]);
    const paidSettles = runs.reduce((sum, r) => sum + (r.settled.paid ?? 0), 0);
    expect(paidSettles).toBe(4);
    for (const placed of orders) {
      const row = await orderRow(placed.order.id);
      expect(row).toMatchObject({ status: 'confirmed', paymentStatus: 'paid' });
      expect(row.statusEvents.filter((e) => e.status === 'confirmed')).toHaveLength(1);
      expect(await stockOf(placed.variantId)).toBe(99);
      expect(await refundsOf(placed.order.id)).toEqual([]);
    }
    report(
      'two reconcile runs',
      runs.map((r) => ({ checked: r.checked, paid: r.settled.paid ?? 0 })),
    );
  });

  it('refund over the ceiling: the database rejects it', async () => {
    const { order, payment } = await onlineOrder(await browser(app), newPhone());
    await mock.complete(payment!.id, 'success');
    await ipn(payment!.id);
    const pay = await paymentRow(payment!.id);
    const refund = (amount: number, status: 'pending' | 'failed' = 'pending', online = true) =>
      prisma.refund.create({
        data: {
          orderId: order.id,
          paymentId: online ? pay.id : null,
          amount,
          method: 'bkash',
          status,
        },
      });
    await expect(refund(pay.capturedAmount! + 1)).rejects.toThrow(/refundable amount/);
    await refund(pay.capturedAmount! - 500);
    await expect(refund(501)).rejects.toThrow(/refundable amount/);
    await refund(500);
    await refund(10_000, 'failed'); // failed refunds never count
    // Without a payment (cash on delivery) the ceiling is the order total.
    await expect(refund(order.total + 1, 'pending', false)).rejects.toThrow(/refundable amount/);
    const sum = await prisma.refund.aggregate({
      where: { paymentId: pay.id, status: { not: 'failed' } },
      _sum: { amount: true },
    });
    expect(sum._sum.amount).toBe(pay.capturedAmount);
  });

  it('invariants: ledger matches live orders; refunds never exceed captured money', async () => {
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
    const lastMove = await prisma.$queryRaw<Array<{ id: string }>>`
      SELECT v.id FROM product_variants v
      JOIN LATERAL (SELECT stock_after FROM inventory_movements m WHERE m.variant_id = v.id
                    ORDER BY created_at DESC, id DESC LIMIT 1) m ON true
      WHERE m.stock_after <> v.stock
        AND EXISTS (SELECT 1 FROM inventory_movements o
                    WHERE o.variant_id = v.id AND o.order_id IS NOT NULL)`;
    expect(lastMove).toEqual([]);
    const overRefunded = await prisma.$queryRaw<Array<{ id: string }>>`
      SELECT p.id FROM payments p JOIN refunds r ON r.payment_id = p.id AND r.status <> 'failed'
      GROUP BY p.id HAVING sum(r.amount) > max(coalesce(p.captured_amount, 0))`;
    expect(overRefunded).toEqual([]);
    const wrongAuto = await prisma.$queryRaw<Array<{ id: string }>>`
      SELECT r.id FROM refunds r JOIN payments p ON p.id = r.payment_id
      WHERE r.reason IN ('duplicate_payment', 'late_payment', 'amount_mismatch')
        AND r.amount <> p.captured_amount`;
    expect(wrongAuto).toEqual([]);
    const counts = await prisma.$queryRaw<Array<{ reason: string; n: number }>>`
      SELECT coalesce(reason, '-') AS reason, count(*)::int AS n FROM refunds GROUP BY 1 ORDER BY 1`;
    report('refunds by reason', counts);
  });
});
