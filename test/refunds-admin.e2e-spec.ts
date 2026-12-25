import { randomUUID } from 'node:crypto';

import type { NestExpressApplication } from '@nestjs/platform-express';
import { Redis } from 'ioredis';
import request, { type Response } from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { seedDemo } from '../prisma/seed/demo.js';
import type { CreateOrderResponse, PaymentSession } from '../src/contract/types/index.js';
import { API_PREFIX, createApp } from '../src/bootstrap.js';
import type { PrismaClient } from '../src/generated/prisma/client.js';
import { MockGateway } from '../src/modules/payments/gateway/mock.gateway.js';
import {
  REFUND_LEASE_MS,
  RefundProcessingService,
} from '../src/modules/payments/refunds/refund-processing.service.js';
import { loggedInAdmin } from './helpers/admin.js';
import { type Browser, browser, newCustomer } from './helpers/customer.js';
import { createTestPrisma, truncateAll } from './helpers/db.js';
import { TEST_OTP_CODE, testEnv } from './helpers/test-env.js';

const START = Date.parse('2026-12-28T06:00:00.000Z');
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
let refunds: RefundProcessingService;
let location: { divisionId: string; districtId: string; areaId: string };
let pool: Array<{ id: string; productId: string; price: number }> = [];

const report = (name: string, value: unknown) => {
  if (process.env.ORDERS_REPORT) {
    process.stdout.write(`[refunds-admin] ${name}: ${JSON.stringify(value)}\n`);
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
  refunds = app.get(RefundProcessingService);
  const orders = await prisma.setting.findUniqueOrThrow({ where: { key: 'orders' } });
  await prisma.setting.update({
    where: { key: 'orders' },
    data: {
      value: {
        ...(orders.value as object),
        maxPendingCodOrders: 1000,
        maxUnpaidOnlineOrders: 1000,
      },
    },
  });
  const area = await prisma.area.findFirstOrThrow({
    where: { shippingZone: 'inside_dhaka' },
    include: { district: true },
    orderBy: { name: 'asc' },
  });
  location = { divisionId: area.district.divisionId, districtId: area.districtId, areaId: area.id };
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
  nowMs += 60 * 60_000;
});

afterAll(async () => {
  await app?.close();
  await redis?.quit();
  await prisma?.$disconnect();
});

/* ─── Helpers ─────────────────────────────────────────────────────────────── */

type Role = 'admin' | 'manager' | 'editor' | 'order_handler';
const admin = (role: Role = 'manager') => loggedInAdmin(app, prisma, role, stepClock);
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
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const stagger = (round: number, n: number) =>
  Array.from({ length: n }, (_, i) => ((i + round) % n) * 40);

let shared: string | null = null;
/** One variant with plenty of stock for orders whose stock does not matter here. */
async function anyVariant() {
  if (!shared) shared = (await variant(1_000_000)).id;
  return { id: shared };
}

async function variant(stock = 50) {
  const next = pool.shift();
  if (!next) throw new Error('variant pool exhausted');
  await prisma.productVariant.update({ where: { id: next.id }, data: { stock } });
  return next;
}
const orderRow = (id: string) => prisma.order.findUniqueOrThrow({ where: { id } });
const refundRow = (id: string) => prisma.refund.findUniqueOrThrow({ where: { id } });
const refundsOf = (orderId: string) =>
  prisma.refund.findMany({ where: { orderId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });

let phoneCounter = 0;
const newPhone = () => `0171${String(++phoneCounter).padStart(7, '0')}`;
const address = (phone: string) => ({
  fullName: 'Rahim Uddin',
  phone,
  ...location,
  addressLine: 'House 7, Road 2',
});

async function checkoutToken(b: Browser, phone: string) {
  await b.post('/otp/request', { phone, purpose: 'checkout' }).expect(200);
  const verified = await b
    .post('/otp/verify', { phone, purpose: 'checkout', code: TEST_OTP_CODE })
    .expect(200);
  return (verified.body as { verificationToken: string }).verificationToken;
}

/** OTP login (request → verify → login); returns the login response. */
async function otpLogin(b: Browser, phone: string) {
  await b.post('/otp/request', { phone, purpose: 'login' }).expect(200);
  const verified = await b
    .post('/otp/verify', { phone, purpose: 'login', code: TEST_OTP_CODE })
    .expect(200);
  const token = (verified.body as { verificationToken: string }).verificationToken;
  return b.post('/auth/login/otp', { phone, phoneVerificationToken: token });
}
/** Register attempt; the first error code on the way (or 201). */
async function registerAttempt(phone: string) {
  const b = await browser(app);
  const req = await b.post('/otp/request', { phone, purpose: 'register' });
  if (req.status !== 200) return errorOf(req).code;
  const verified = await b.post('/otp/verify', {
    phone,
    purpose: 'register',
    code: TEST_OTP_CODE,
  });
  if (verified.status !== 200) return errorOf(verified).code;
  const token = (verified.body as { verificationToken: string }).verificationToken;
  const res = await b.post('/auth/register', {
    name: 'Someone Else',
    phone,
    phoneVerificationToken: token,
  });
  return res.status === 201 ? '201' : errorOf(res).code;
}

function place(b: Browser, body: object) {
  return b.post('/orders', { captchaToken: 'test', ...body }).set('Idempotency-Key', randomUUID());
}

async function codOrder(variantId: string, quantity = 1) {
  const c = await newCustomer(app, newPhone());
  const res = await place(c.b, {
    items: [{ variantId, quantity }],
    shippingAddress: address(c.phone),
    paymentMethod: 'cod',
  }).expect(201);
  return { ...c, order: (res.body as CreateOrderResponse).order };
}

/** A paid online order (logged-in customer, so a second session can be opened). */
async function paidOrder(quantity = 1) {
  const v = await anyVariant();
  const c = await newCustomer(app, newPhone());
  const res = await place(c.b, {
    items: [{ variantId: v.id, quantity }],
    shippingAddress: address(c.phone),
    paymentMethod: 'bkash',
  }).expect(201);
  const body = res.body as CreateOrderResponse;
  await pay(body.payment!.id);
  return { ...c, v, order: body.order, sessionId: body.payment!.id };
}

async function ipn(sessionId: string) {
  return request(app.getHttpServer())
    .post(`/${API_PREFIX}/payments/ipn/mock`)
    .send((await mock.ipnBody(sessionId))!);
}
async function pay(sessionId: string, extra: object = {}) {
  await mock.complete(sessionId, 'success', extra);
  expect((await ipn(sessionId)).status).toBe(200);
}

async function deliveredCod() {
  const v = await anyVariant();
  const c = await codOrder(v.id);
  const { b } = await admin('order_handler');
  for (const to of ['confirmed', 'packed', 'shipped', 'delivered'] as const) {
    const { version } = await orderRow(c.order.id);
    await b
      .post(`/admin/orders/${c.order.id}/status`, {
        version,
        to,
        ...(to === 'shipped' ? { courier: { name: 'Pathao', trackingNumber: 'PTH-1' } } : {}),
      })
      .expect(200);
  }
  return { ...c, v };
}

async function newRefund(b: Browser, orderId: string, body: object) {
  const res = await b.post(`/admin/orders/${orderId}/refunds`, body).expect(201);
  return (res.body as { id: string }).id;
}
const versionOfRefund = async (id: string) => (await refundRow(id)).version;
const processRefund = async (b: Browser, id: string, body: object) =>
  b.post(`/admin/refunds/${id}/process`, { version: await versionOfRefund(id), ...body });
async function processOk(b: Browser, id: string, body: object) {
  const res = await processRefund(b, id, body);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res;
}
/** Lets the current gateway attempt's lease run out. */
const pastLease = () => {
  nowMs += REFUND_LEASE_MS + 5_000;
};

/* ─── Refund processing ───────────────────────────────────────────────────── */

describe('refund processing', () => {
  it('gateway process ×10 in parallel → exactly one refund call, one payout, order refunded', async () => {
    const { b } = await admin();
    const { order } = await paidOrder();
    const id = await newRefund(b, order.id, { amount: order.total, reason: 'goodwill' });
    const version = await versionOfRefund(id);
    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        b.post(`/admin/refunds/${id}/process`, { version, mode: 'gateway' }),
      ),
    );
    const counts = tally(responses);
    report('gateway process ×10', counts);
    expect(counts['200']).toBe(1);
    expect(
      responses
        .filter((r) => r.status !== 200)
        .every((r) => ['REFUND_IN_PROGRESS', 'REFUND_NOT_PENDING'].includes(errorOf(r).code!)),
    ).toBe(true);
    expect(await mock.refundCounters()).toEqual({ calls: 1, paidOut: 1 });
    expect(await refundRow(id)).toMatchObject({
      status: 'processed',
      mode: 'gateway',
      attempts: 1,
    });
    expect((await orderRow(order.id)).paymentStatus).toBe('refunded');
    // The customer API shows it too.
    expect(
      (await b.get(`/admin/orders/${order.id}`).expect(200)).body as { paymentStatus: string },
    ).toMatchObject({ paymentStatus: 'refunded' });
  });

  it('refund made but the answer timed out → stays processing; reconcile sees processed, no new refund call', async () => {
    const { b } = await admin();
    const { order } = await paidOrder();
    const id = await newRefund(b, order.id, { amount: order.total, reason: 'goodwill' });
    await mock.failNextRefunds('lostAnswer', 1);
    const res = await processOk(b, id, { mode: 'gateway' });
    expect(res.body).toMatchObject({ status: 'processing', canResolve: false });
    expect((res.body as { lastError: string }).lastError).toMatch(/did not answer/);
    expect(await mock.refundCounters()).toEqual({ calls: 1, paidOut: 1 });

    // Inside the lease nothing touches it (reconcile and staff alike).
    expect((await refunds.reconcile()).checked).toBe(0);
    const early = await b.post(`/admin/refunds/${id}/resolve`, {
      version: await versionOfRefund(id),
      outcome: 'not_refunded',
      note: 'Customer says no money',
    });
    expect(errorOf(early)).toEqual({ status: 409, code: 'REFUND_IN_PROGRESS' });

    pastLease();
    const report1 = await refunds.reconcile();
    expect(report1).toMatchObject({ checked: 1, processed: 1, resent: 0 });
    expect(await mock.refundCounters()).toEqual({ calls: 1, paidOut: 1 });
    expect(await refundRow(id)).toMatchObject({ status: 'processed' });
    expect((await orderRow(order.id)).paymentStatus).toBe('refunded');
    pastLease();
    expect((await refunds.reconcile()).checked).toBe(0);
  });

  it('crash before the gateway call → refundStatus not_found → refund() exactly once', async () => {
    const { b } = await admin();
    const { order } = await paidOrder();
    const id = await newRefund(b, order.id, { amount: order.total, reason: 'goodwill' });
    // What a crash right after the claim commit leaves behind.
    await prisma.refund.update({
      where: { id },
      data: {
        status: 'processing',
        mode: 'gateway',
        attempts: 1,
        processingStartedAt: new Date(nowMs),
        gatewayAttemptedAt: new Date(nowMs),
      },
    });
    pastLease();
    const [first, second] = await Promise.all([refunds.reconcile(), refunds.reconcile()]);
    report('crash: two reconcile runs', [first, second]);
    expect(first.resent + second.resent).toBe(1);
    expect(await mock.refundCounters()).toEqual({ calls: 1, paidOut: 1 });
    expect(await refundRow(id)).toMatchObject({ status: 'processed', attempts: 1 });
    pastLease();
    await refunds.reconcile();
    expect(await mock.refundCounters()).toEqual({ calls: 1, paidOut: 1 });
  });

  it('manual and gateway process of one refund in parallel → exactly one wins (×6)', async () => {
    const { b } = await admin();
    const winners: string[] = [];
    for (let round = 0; round < 6; round++) {
      await redis.del('mockpay:refund-calls', 'mockpay:refund-paid-out');
      const { order } = await paidOrder();
      const id = await newRefund(b, order.id, { amount: order.total, reason: 'goodwill' });
      const version = await versionOfRefund(id);
      const delays = stagger(round, 2);
      const [manual, gateway] = await Promise.all([
        sleep(delays[0]!).then(() =>
          b.post(`/admin/refunds/${id}/process`, {
            version,
            mode: 'manual',
            reference: `BKASH-${round}-TRX`,
          }),
        ),
        sleep(delays[1]!).then(() =>
          b.post(`/admin/refunds/${id}/process`, { version, mode: 'gateway' }),
        ),
      ]);
      expect([manual.status, gateway.status].filter((s) => s === 200)).toHaveLength(1);
      const row = await refundRow(id);
      expect(row.status).toBe('processed');
      const counters = await mock.refundCounters();
      if (manual.status === 200) {
        winners.push('manual');
        expect(row.mode).toBe('manual');
        expect(counters).toEqual({ calls: 0, paidOut: 0 });
      } else {
        winners.push('gateway');
        expect(row.mode).toBe('gateway');
        expect(counters).toEqual({ calls: 1, paidOut: 1 });
      }
      expect((await orderRow(order.id)).paymentStatus).toBe('refunded');
    }
    report('manual vs gateway winners', winners);
  });

  it('reconcile vs staff resolve in parallel → one result, money sent once (×6)', async () => {
    const outcomes: string[] = [];
    for (let round = 0; round < 6; round++) {
      const { b } = await admin(); // fresh re-auth each round (the clock moves past leases)
      await redis.del('mockpay:refund-calls', 'mockpay:refund-paid-out');
      const { order } = await paidOrder();
      const id = await newRefund(b, order.id, { amount: order.total, reason: 'goodwill' });
      await mock.failNextRefunds('lostAnswer', 1);
      await processOk(b, id, { mode: 'gateway' });
      pastLease();
      const version = await versionOfRefund(id);
      const delays = stagger(round, 2);
      const [, resolved] = await Promise.all([
        sleep(delays[0]!).then(() => refunds.reconcile()),
        sleep(delays[1]!).then(() =>
          b.post(`/admin/refunds/${id}/resolve`, {
            version,
            outcome: 'not_refunded',
            note: 'Not visible in the gateway panel',
          }),
        ),
      ]);
      const row = await refundRow(id);
      expect(await mock.refundCounters()).toEqual({ calls: 1, paidOut: 1 });
      if (resolved.status === 200) {
        // Staff first: the gateway's later "processed" only raises a review flag.
        expect(row).toMatchObject({ status: 'failed', resolution: 'not_refunded' });
        await refunds.reconcile();
        expect((await refundRow(id)).reviewReason).toBe('gateway_processed_after_not_refunded');
        outcomes.push('staff');
      } else {
        expect(['REFUND_IN_PROGRESS', 'REFUND_NOT_PENDING', 'VERSION_CONFLICT']).toContain(
          errorOf(resolved).code,
        );
        expect(row.status).toBe('processed');
        outcomes.push('reconcile');
      }
    }
    report('reconcile vs resolve', outcomes);
  });

  it('khyal 4: gateway reports processed after staff said not refunded → review flag, never sent again, retry refused', async () => {
    const { b } = await admin();
    const { order } = await paidOrder();
    const id = await newRefund(b, order.id, { amount: order.total, reason: 'goodwill' });
    await mock.failNextRefunds('lostAnswer', 1);
    await processOk(b, id, { mode: 'gateway' });
    pastLease();
    // The status check is down when staff decide.
    await mock.failNextRefunds('statusDown', 5);
    const resolved = await b
      .post(`/admin/refunds/${id}/resolve`, {
        version: await versionOfRefund(id),
        outcome: 'not_refunded',
        note: 'Gateway panel shows nothing',
      })
      .expect(200);
    expect(resolved.body).toMatchObject({ status: 'failed', resolution: 'not_refunded' });
    await redis.del('mockpay:refund-status-down');
    await refunds.reconcile();
    const row = await refundRow(id);
    expect(row).toMatchObject({
      status: 'failed',
      reviewReason: 'gateway_processed_after_not_refunded',
    });
    const retry = await b.post(`/admin/refunds/${id}/retry`, { version: row.version });
    expect(errorOf(retry)).toEqual({ status: 409, code: 'REFUND_NEEDS_REVIEW' });
    expect(await mock.refundCounters()).toEqual({ calls: 1, paidOut: 1 });
    expect((await orderRow(order.id)).paymentStatus).toBe('paid');
    const flagged = await b.get('/admin/refunds?needsAttention=true').expect(200);
    expect((flagged.body as { items: Array<{ id: string }> }).items.map((r) => r.id)).toContain(id);
  });

  it('staff resolve: processed (reference) after the lease; state rules (note b)', async () => {
    const { b } = await admin();
    const { order } = await paidOrder();
    const id = await newRefund(b, order.id, { amount: order.total, reason: 'goodwill' });
    await mock.failNextRefunds('down', 1);
    await processOk(b, id, { mode: 'gateway' });
    // A processing refund can never be failed or retried directly.
    const failed = await b.post(`/admin/refunds/${id}/fail`, {
      version: await versionOfRefund(id),
      note: 'Never mind',
    });
    expect(errorOf(failed)).toEqual({ status: 409, code: 'REFUND_IN_PROGRESS' });
    const retried = await b.post(`/admin/refunds/${id}/retry`, {
      version: await versionOfRefund(id),
    });
    expect(errorOf(retried)).toEqual({ status: 409, code: 'REFUND_NOT_PENDING' });
    pastLease();
    // Missing reference / note → 422.
    const bad = await b.post(`/admin/refunds/${id}/resolve`, {
      version: await versionOfRefund(id),
      outcome: 'processed',
    });
    expect(errorOf(bad)).toEqual({ status: 422, code: 'VALIDATION_FAILED' });
    const stale = await b.post(`/admin/refunds/${id}/resolve`, {
      version: 1,
      outcome: 'processed',
      reference: 'BKASH-REF-998877',
    });
    expect(errorOf(stale)).toEqual({ status: 409, code: 'VERSION_CONFLICT' });
    const ok = await b
      .post(`/admin/refunds/${id}/resolve`, {
        version: await versionOfRefund(id),
        outcome: 'processed',
        reference: 'BKASH-REF-998877',
        note: 'Seen in the merchant panel',
      })
      .expect(200);
    expect(ok.body).toMatchObject({ status: 'processed', resolution: 'manual_processed' });
    expect((await orderRow(order.id)).paymentStatus).toBe('refunded');
    const audit = await prisma.auditLog.findFirstOrThrow({
      where: { entityId: id, action: 'refund.resolved' },
    });
    expect(JSON.stringify(audit.after)).not.toContain('BKASH-REF-998877');
    expect(JSON.stringify(audit.after)).toContain('8877');
  });

  it('gateway refuses → failed; retry checks the gateway first, then a new attempt pays once', async () => {
    const { b } = await admin();
    const { order } = await paidOrder();
    const id = await newRefund(b, order.id, { amount: order.total, reason: 'goodwill' });
    await mock.failNextRefunds('refuse', 1);
    const res = await processOk(b, id, { mode: 'gateway' });
    expect(res.body).toMatchObject({ status: 'failed', attempts: 1 });
    await b.post(`/admin/refunds/${id}/retry`, { version: await versionOfRefund(id) }).expect(200);
    expect(await refundRow(id)).toMatchObject({ status: 'pending', resolution: null });
    const again = await processOk(b, id, { mode: 'gateway' });
    expect(again.body).toMatchObject({ status: 'processed', attempts: 2 });
    expect(await mock.refundCounters()).toEqual({ calls: 2, paidOut: 1 });
  });

  it('COD refunds are manual only (method + reference); pending refunds can be cancelled', async () => {
    const { b } = await admin();
    const c = await deliveredCod();
    const noMethod = await b.post(`/admin/orders/${c.order.id}/refunds`, {
      amount: 1000,
      reason: 'goodwill',
    });
    expect(errorOf(noMethod)).toEqual({ status: 422, code: 'VALIDATION_FAILED' });
    const id = await newRefund(b, c.order.id, {
      amount: c.order.total,
      reason: 'customer_return',
      method: 'bkash',
    });
    const gateway = await processRefund(b, id, { mode: 'gateway' });
    expect(errorOf(gateway)).toEqual({ status: 422, code: 'VALIDATION_FAILED' });
    const noRef = await processRefund(b, id, { mode: 'manual' });
    expect(errorOf(noRef)).toEqual({ status: 422, code: 'VALIDATION_FAILED' });
    const cancelled = await b
      .post(`/admin/refunds/${id}/fail`, {
        version: await versionOfRefund(id),
        note: 'Wrong amount',
      })
      .expect(200);
    expect(cancelled.body).toMatchObject({ status: 'failed' });
    const id2 = await newRefund(b, c.order.id, {
      amount: c.order.total,
      reason: 'customer_return',
      method: 'nagad',
    });
    await processOk(b, id2, { mode: 'manual', reference: 'NAGAD-7788' });
    expect(await refundRow(id2)).toMatchObject({ status: 'processed', mode: 'manual' });
    expect((await orderRow(c.order.id)).paymentStatus).toBe('refunded');
    expect(await mock.refundCounters()).toEqual({ calls: 0, paidOut: 0 });
  });

  it('partial refunds ×3 keep the order paid, the last one makes it refunded; the ceiling holds', async () => {
    const { b } = await admin();
    const { order } = await paidOrder(2);
    const part = Math.floor(order.total / 4);
    for (let i = 0; i < 3; i++) {
      const id = await newRefund(b, order.id, { amount: part, reason: 'partial_return' });
      await processOk(b, id, { mode: 'gateway' });
      expect((await orderRow(order.id)).paymentStatus).toBe('paid');
    }
    const over = await b.post(`/admin/orders/${order.id}/refunds`, {
      amount: order.total - 3 * part + 1,
      reason: 'goodwill',
    });
    expect(errorOf(over)).toEqual({ status: 422, code: 'REFUND_EXCEEDS_PAID' });
    expect(over.body.details).toEqual({ refundable: order.total - 3 * part });
    const last = await newRefund(b, order.id, {
      amount: order.total - 3 * part,
      reason: 'goodwill',
    });
    await processOk(b, last, { mode: 'gateway' });
    expect((await orderRow(order.id)).paymentStatus).toBe('refunded');
    const rows = await refundsOf(order.id);
    expect(rows.reduce((sum, r) => sum + r.amount, 0)).toBe(order.total);
    const more = await b.post(`/admin/orders/${order.id}/refunds`, {
      amount: 1,
      reason: 'goodwill',
    });
    expect(errorOf(more)).toEqual({ status: 422, code: 'REFUND_EXCEEDS_PAID' });
    expect(await mock.refundCounters()).toEqual({ calls: 4, paidOut: 4 });
  });

  it('duplicate payment refund processed → the order stays paid (note c)', async () => {
    const { b } = await admin();
    const v = await anyVariant();
    const c = await newCustomer(app, newPhone());
    const res = await place(c.b, {
      items: [{ variantId: v.id, quantity: 1 }],
      shippingAddress: address(c.phone),
      paymentMethod: 'bkash',
    }).expect(201);
    const { order, payment } = res.body as CreateOrderResponse;
    const second = (await c.b.post(`/me/orders/${order.orderNumber}/pay`).expect(200))
      .body as PaymentSession;
    await pay(payment!.id);
    await pay(second.id);
    const [dup] = await refundsOf(order.id);
    expect(dup).toMatchObject({ reason: 'duplicate_payment', status: 'pending' });
    await processOk(b, dup!.id, { mode: 'gateway' });
    expect(await refundRow(dup!.id)).toMatchObject({ status: 'processed' });
    expect((await orderRow(order.id)).paymentStatus).toBe('paid');
    // The order's own money is still fully refundable.
    const detail = (await b.get(`/admin/orders/${order.id}`).expect(200)).body as {
      money: { refundable: number };
    };
    expect(detail.money.refundable).toBe(order.total);
  });

  it('return, admin cancel and a manual refund in parallel never pass the ceiling (×4 each)', async () => {
    const { b } = await admin('manager');
    const results: unknown[] = [];
    for (let round = 0; round < 4; round++) {
      // Delivered COD: return with a full refund vs a manual full refund.
      const c = await deliveredCod();
      const { version } = await orderRow(c.order.id);
      const delays = stagger(round, 2);
      const [ret, manual] = await Promise.all([
        sleep(delays[0]!).then(() =>
          b.post(`/admin/orders/${c.order.id}/return`, {
            version,
            note: 'Customer returned it',
            items: [{ itemId: c.order.items[0]!.id, disposition: 'restock' }],
            refund: { amount: c.order.total, method: 'bkash' },
          }),
        ),
        sleep(delays[1]!).then(() =>
          b.post(`/admin/orders/${c.order.id}/refunds`, {
            amount: c.order.total,
            reason: 'goodwill',
            method: 'nagad',
          }),
        ),
      ]);
      const live = (await refundsOf(c.order.id)).filter((r) => r.status !== 'failed');
      expect(live.reduce((s, r) => s + r.amount, 0)).toBeLessThanOrEqual(c.order.total);
      expect(live).toHaveLength(1);
      results.push(['return', ret.status, manual.status]);

      // Paid online, confirmed: admin cancel (refunds the rest) vs a manual full refund.
      const p = await paidOrder();
      const v2 = (await orderRow(p.order.id)).version;
      const [cancel, manual2] = await Promise.all([
        sleep(delays[0]!).then(() =>
          b.post(`/admin/orders/${p.order.id}/cancel`, {
            version: v2,
            reason: 'customer_request',
          }),
        ),
        sleep(delays[1]!).then(() =>
          b.post(`/admin/orders/${p.order.id}/refunds`, {
            amount: p.order.total,
            reason: 'goodwill',
          }),
        ),
      ]);
      expect(cancel.status).toBe(200);
      const live2 = (await refundsOf(p.order.id)).filter((r) => r.status !== 'failed');
      expect(live2.reduce((s, r) => s + r.amount, 0)).toBe(p.order.total);
      expect(live2).toHaveLength(1);
      results.push(['cancel', cancel.status, manual2.status, live2[0]!.reason]);
    }
    report('ceiling races', results);
  });

  it('permissions and re-auth: order handler records but cannot send; stale re-auth → 403', async () => {
    const handler = await admin('order_handler');
    const { order } = await paidOrder();
    const id = await newRefund(handler.b, order.id, { amount: 1000, reason: 'goodwill' });
    const denied = await processRefund(handler.b, id, { mode: 'gateway' });
    expect(errorOf(denied)).toEqual({ status: 403, code: 'FORBIDDEN' });
    const editor = await admin('editor');
    expect(errorOf(await editor.b.get('/admin/refunds'))).toEqual({
      status: 403,
      code: 'FORBIDDEN',
    });
    const manager = await admin('manager');
    await prisma.adminSession.updateMany({
      where: { adminUserId: manager.id },
      data: { reauthAt: null },
    });
    const stale = await processRefund(manager.b, id, { mode: 'gateway' });
    expect(errorOf(stale)).toEqual({ status: 403, code: 'REAUTH_REQUIRED' });
    expect(await mock.refundCounters()).toEqual({ calls: 0, paidOut: 0 });
    const list = await handler.b.get(`/admin/refunds?orderId=${order.id}`).expect(200);
    expect((list.body as { total: number }).total).toBe(1);
  });
});

/* ─── Payment review ──────────────────────────────────────────────────────── */

describe('payment review', () => {
  async function txnConflict() {
    const first = await paidOrder();
    const shared = (
      await prisma.payment.findUniqueOrThrow({ where: { sessionId: first.sessionId } })
    ).gatewayTxnId!;
    const v = await anyVariant();
    const b = await browser(app);
    const phone = newPhone();
    const res = await place(b, {
      items: [{ variantId: v.id, quantity: 1 }],
      shippingAddress: address(phone),
      paymentMethod: 'nagad',
    }).expect(201);
    const body = res.body as CreateOrderResponse;
    await pay(body.payment!.id, { txnId: shared });
    const payment = await prisma.payment.findUniqueOrThrow({
      where: { sessionId: body.payment!.id },
    });
    expect(payment.reviewReason).toBe('txn_conflict');
    return { order: body.order, payment, first };
  }

  it("txn conflict: dismiss only; refund and apply refused; no refund ever reaches the other order's payment", async () => {
    const { b } = await admin('manager');
    const { order, payment, first } = await txnConflict();
    const listed = await b.get('/admin/payments/reviews?resolved=false').expect(200);
    expect(
      (listed.body as { items: Array<{ id: string; actions: string[] }> }).items.find(
        (p) => p.id === payment.id,
      )?.actions,
    ).toEqual(['dismiss']);
    const flagged = await b.get('/admin/orders?needsReview=true&pageSize=100').expect(200);
    expect((flagged.body as { items: Array<{ id: string }> }).items.map((o) => o.id)).toContain(
      order.id,
    );

    const handler = await admin('order_handler');
    const denied = await handler.b.post(`/admin/payments/${payment.id}/review/resolve`, {
      action: 'dismiss',
      note: 'Looks fine',
    });
    expect(errorOf(denied)).toEqual({ status: 403, code: 'FORBIDDEN' });
    for (const action of ['refund_captured', 'apply_to_order']) {
      const res = await b.post(`/admin/payments/${payment.id}/review/resolve`, {
        action,
        note: 'Try it',
      });
      expect(errorOf(res), action).toEqual({ status: 422, code: 'REVIEW_ACTION_NOT_ALLOWED' });
      expect((res.body as { details: { allowed: string[] } }).details.allowed).toEqual(['dismiss']);
    }
    const noNote = await b.post(`/admin/payments/${payment.id}/review/resolve`, {
      action: 'dismiss',
    });
    expect(errorOf(noNote)).toEqual({ status: 422, code: 'VALIDATION_FAILED' });

    const ok = await b
      .post(`/admin/payments/${payment.id}/review/resolve`, {
        action: 'dismiss',
        note: 'Same txn id as order of another customer; checked at the gateway',
      })
      .expect(200);
    expect(ok.body).toMatchObject({ resolution: 'dismissed', actions: [] });
    const twice = await b.post(`/admin/payments/${payment.id}/review/resolve`, {
      action: 'dismiss',
      note: 'Again',
    });
    expect(errorOf(twice)).toEqual({ status: 409, code: 'REVIEW_ALREADY_RESOLVED' });
    const after = await b.get('/admin/orders?needsReview=true&pageSize=100').expect(200);
    expect((after.body as { items: Array<{ id: string }> }).items.map((o) => o.id)).not.toContain(
      order.id,
    );
    // Neither the reviewed payment nor the other order's payment got a refund.
    const firstPayment = await prisma.payment.findUniqueOrThrow({
      where: { sessionId: first.sessionId },
    });
    expect(
      await prisma.refund.count({ where: { paymentId: { in: [payment.id, firstPayment.id] } } }),
    ).toBe(0);
    expect(await refundsOf(first.order.id)).toEqual([]);
    expect(await refundsOf(order.id)).toEqual([]);
    expect((await orderRow(first.order.id)).paymentStatus).toBe('paid');
  });

  it('currency mismatch: refund_captured → review_refund of the captured amount; never makes the order refunded', async () => {
    const { b } = await admin('manager');
    const guest = await browser(app);
    const res = await place(guest, {
      items: [{ variantId: (await anyVariant()).id, quantity: 1 }],
      shippingAddress: address(newPhone()),
      paymentMethod: 'card',
    }).expect(201);
    const { order, payment: session } = res.body as CreateOrderResponse;
    await pay(session!.id, { currency: 'USD' });
    const payment = await prisma.payment.findUniqueOrThrow({ where: { sessionId: session!.id } });
    await b
      .post(`/admin/payments/${payment.id}/review/resolve`, {
        action: 'refund_captured',
        note: 'Paid in USD; refund',
      })
      .expect(200);
    const [refund] = await refundsOf(order.id);
    expect(refund).toMatchObject({
      paymentId: payment.id,
      amount: payment.capturedAmount,
      reason: 'review_refund',
      status: 'pending',
    });
    await processOk(b, refund!.id, { mode: 'gateway' });
    expect((await orderRow(order.id)).paymentStatus).not.toBe('refunded');
  });

  it('currency mismatch: apply_to_order refused; resolve ×5 in parallel → one 200, four 409', async () => {
    const { b } = await admin('admin');
    const v = await anyVariant();
    const guest = await browser(app);
    const res = await place(guest, {
      items: [{ variantId: v.id, quantity: 1 }],
      shippingAddress: address(newPhone()),
      paymentMethod: 'card',
    }).expect(201);
    const sessionId = (res.body as CreateOrderResponse).payment!.id;
    await pay(sessionId, { currency: 'USD' });
    const payment = await prisma.payment.findUniqueOrThrow({ where: { sessionId } });
    expect(payment.reviewReason).toBe('currency_mismatch');
    const apply = await b.post(`/admin/payments/${payment.id}/review/resolve`, {
      action: 'apply_to_order',
      note: 'Apply it',
    });
    expect(errorOf(apply)).toEqual({ status: 422, code: 'REVIEW_ACTION_NOT_ALLOWED' });
    const responses = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        b.post(`/admin/payments/${payment.id}/review/resolve`, {
          action: i % 2 ? 'dismiss' : 'refund_captured',
          note: `Contender ${i}`,
        }),
      ),
    );
    const counts = tally(responses);
    report('review resolve ×5', counts);
    expect(counts).toEqual({ '200': 1, '409 REVIEW_ALREADY_RESOLVED': 4 });
    const row = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
    const refundCount = await prisma.refund.count({ where: { paymentId: payment.id } });
    expect(refundCount).toBe(row.reviewResolution === 'refund_captured' ? 1 : 0);
  });

  it('session mismatch → apply_to_order: unpaid order becomes paid; already paid → duplicate refund', async () => {
    const { b } = await admin('manager');
    // a. The order is still unpaid.
    const v = await anyVariant();
    const guest = await browser(app);
    const res = await place(guest, {
      items: [{ variantId: v.id, quantity: 1 }],
      shippingAddress: address(newPhone()),
      paymentMethod: 'bkash',
    }).expect(201);
    const { order, payment: session } = res.body as CreateOrderResponse;
    await mock.complete(session!.id, 'success');
    const payment = await prisma.payment.update({
      where: { sessionId: session!.id },
      data: { reviewReason: 'session_mismatch' },
    });
    const applied = await b
      .post(`/admin/payments/${payment.id}/review/resolve`, {
        action: 'apply_to_order',
        note: 'Gateway echoed a wrong session id; amount is right',
      })
      .expect(200);
    expect(applied.body).toMatchObject({ resolution: 'apply_to_order', status: 'paid' });
    expect(await orderRow(order.id)).toMatchObject({
      status: 'confirmed',
      paymentStatus: 'paid',
    });

    // b. The order was paid by another session meanwhile.
    const c = await newCustomer(app, newPhone());
    const v2 = await anyVariant();
    const res2 = await place(c.b, {
      items: [{ variantId: v2.id, quantity: 1 }],
      shippingAddress: address(c.phone),
      paymentMethod: 'bkash',
    }).expect(201);
    const body2 = res2.body as CreateOrderResponse;
    const second = (await c.b.post(`/me/orders/${body2.order.orderNumber}/pay`).expect(200))
      .body as PaymentSession;
    await pay(body2.payment!.id);
    await mock.complete(second.id, 'success');
    const reviewed = await prisma.payment.update({
      where: { sessionId: second.id },
      data: { reviewReason: 'session_mismatch' },
    });
    await b
      .post(`/admin/payments/${reviewed.id}/review/resolve`, {
        action: 'apply_to_order',
        note: 'Apply; order already paid',
      })
      .expect(200);
    const rows = await refundsOf(body2.order.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ paymentId: reviewed.id, reason: 'duplicate_payment' });
    expect((await orderRow(body2.order.id)).paymentStatus).toBe('paid');
  });
});

/* ─── Customers ───────────────────────────────────────────────────────────── */

describe('customers', () => {
  it('list masks phone and email; detail shows them with stats (failed deliveries)', async () => {
    const { b } = await admin('order_handler');
    const c = await deliveredCod();
    await prisma.user.update({ where: { id: c.userId }, data: { email: 'rahim@example.com' } });
    const list = await b.get(`/admin/customers?q=${c.phone}`).expect(200);
    const items = (list.body as { items: Array<{ id: string; phone: string; email: string }> })
      .items;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: c.userId,
      phone: `${c.phone.slice(0, 3)}•••••${c.phone.slice(-3)}`,
      email: 'r•••@example.com',
    });
    // A second order that fails delivery.
    const o2 = await place(c.b, {
      items: [{ variantId: c.v.id, quantity: 1 }],
      shippingAddress: address(c.phone),
      paymentMethod: 'cod',
    }).expect(201);
    const id2 = (o2.body as CreateOrderResponse).order.id;
    for (const to of ['confirmed', 'packed', 'shipped'] as const) {
      const { version } = await orderRow(id2);
      await b
        .post(`/admin/orders/${id2}/status`, {
          version,
          to,
          ...(to === 'shipped' ? { courier: { name: 'Pathao', trackingNumber: 'PTH-2' } } : {}),
        })
        .expect(200);
    }
    await b
      .post(`/admin/orders/${id2}/delivery-failed`, {
        version: (await orderRow(id2)).version,
        note: 'Not reachable',
      })
      .expect(200);
    const detail = await b.get(`/admin/customers/${c.userId}`).expect(200);
    expect(detail.body).toMatchObject({
      phone: c.phone,
      email: 'rahim@example.com',
      status: 'active',
      codBlocked: false,
      stats: { orderCount: 2, delivered: 1, failedDeliveries: 1, totalSpent: c.order.total },
    });
    const orders = await b.get(`/admin/customers/${c.userId}/orders`).expect(200);
    expect((orders.body as { total: number }).total).toBe(2);
    const editor = await admin('editor');
    expect(errorOf(await editor.b.get('/admin/customers'))).toEqual({
      status: 403,
      code: 'FORBIDDEN',
    });
  });

  it('block: sessions end at once, login/OTP login/register refused, pending order untouched; unblock', async () => {
    const { b } = await admin('manager');
    const v = await anyVariant();
    const c = await codOrder(v.id);
    await c.b.get('/me/orders').expect(200); // warm session cache
    const other = await browser(app); // a second session of the same account
    expect((await otpLogin(other, c.phone)).status).toBe(200);
    await other.get('/me/orders').expect(200);

    await b.post(`/admin/customers/${c.userId}/block`, { reason: 'Fake orders' }).expect(200);
    expect(errorOf(await c.b.get('/me/orders'))).toEqual({ status: 401, code: 'UNAUTHENTICATED' });
    expect(errorOf(await other.get('/me/orders'))).toEqual({
      status: 401,
      code: 'UNAUTHENTICATED',
    });
    expect(
      await prisma.customerSession.count({ where: { userId: c.userId, revokedAt: null } }),
    ).toBe(0);

    const login = await otpLogin(await browser(app), c.phone);
    expect(errorOf(login)).toEqual({ status: 403, code: 'ACCOUNT_DISABLED' });
    expect(await registerAttempt(c.phone)).toBe('PHONE_TAKEN');
    expect((await orderRow(c.order.id)).status).toBe('pending');

    await b
      .post(`/admin/customers/${c.userId}/unblock`, { reason: 'Verified by phone' })
      .expect(200);
    const back = await browser(app);
    expect((await otpLogin(back, c.phone)).status).toBe(200);
    await back.get('/me/orders').expect(200);
    const audit = await prisma.auditLog.findMany({
      where: { entityId: c.userId, action: { in: ['customer.blocked', 'customer.unblocked'] } },
    });
    expect(audit).toHaveLength(2);
  });

  it('block vs in-flight requests and order create: every request after the block commit is 401 (×5)', async () => {
    const { b } = await admin('manager');
    const rows: unknown[] = [];
    for (let round = 0; round < 5; round++) {
      const v = await anyVariant();
      const c = await newCustomer(app, newPhone());
      await c.b.get('/me/orders').expect(200); // cached
      const inflight = Array.from({ length: 8 }, (_, i) =>
        sleep(i * 15).then(() => c.b.get('/me/orders')),
      );
      const order = sleep(round * 20).then(() =>
        place(c.b, {
          items: [{ variantId: v.id, quantity: 1 }],
          shippingAddress: address(c.phone),
          paymentMethod: 'cod',
        }),
      );
      const blocked = await sleep(40).then(() =>
        b.post(`/admin/customers/${c.userId}/block`, { reason: 'Race test' }),
      );
      expect(blocked.status).toBe(200);
      const after = await Promise.all(Array.from({ length: 5 }, () => c.b.get('/me/orders')));
      expect(after.every((r) => r.status === 401)).toBe(true);
      const [during, placed] = await Promise.all([Promise.all(inflight), order]);
      // An order that got in before the block stays (pending); after it: 401.
      if (placed.status === 201) {
        const id = (placed.body as CreateOrderResponse).order.id;
        expect((await orderRow(id)).status).toBe('pending');
      } else {
        // The session is gone, so it counts as a guest without a verified phone.
        expect(['401 UNAUTHENTICATED', '403 PHONE_NOT_VERIFIED']).toContain(
          `${placed.status} ${errorOf(placed).code}`,
        );
      }

      rows.push({ during: tally(during), order: placed.status });
    }
    report('block race', rows);
  });
});

/* ─── Blocked phones (COD) ────────────────────────────────────────────────── */

describe('blocked phones', () => {
  it('guest and logged-in, any phone format: COD 403 (neutral message), online 201; unblock frees COD at once', async () => {
    const { b } = await admin('manager');
    const v = await anyVariant();
    const guestPhone = newPhone();
    const account = await newCustomer(app, newPhone());

    // Stored normalized whatever the format.
    const r1 = await b
      .post('/admin/blocked-phones', { phone: `+88${guestPhone}`, reason: 'Fake COD orders' })
      .expect(200);
    expect(r1.body).toEqual({ phone: guestPhone, created: true });
    const r2 = await b
      .post('/admin/blocked-phones', { phone: `88${guestPhone}`, reason: 'Again' })
      .expect(200);
    expect(r2.body).toEqual({ phone: guestPhone, created: false });
    await b
      .post('/admin/blocked-phones', { phone: account.phone, reason: 'Refused 3 parcels' })
      .expect(200);
    const listed = await b.get(`/admin/blocked-phones?q=${`+88${guestPhone}`}`).expect(200);
    expect((listed.body as { items: Array<{ phone: string }> }).items.map((i) => i.phone)).toEqual([
      guestPhone,
    ]);

    // Guest COD with the number written three ways.
    for (const written of [guestPhone, `+88${guestPhone}`, `88${guestPhone}`]) {
      const g = await browser(app);
      const token = await checkoutToken(g, written);
      const res = await place(g, {
        items: [{ variantId: v.id, quantity: 1 }],
        shippingAddress: address(written),
        paymentMethod: 'cod',
        phoneVerificationToken: token,
      });
      expect(errorOf(res), written).toEqual({ status: 403, code: 'COD_NOT_AVAILABLE' });
      expect((res.body as { message: string }).message).not.toMatch(/block/i);
      expect((res.body as { message: string }).message).toMatch(/pay online/i);
      const online = await place(g, {
        items: [{ variantId: v.id, quantity: 1 }],
        shippingAddress: address(written),
        paymentMethod: 'bkash',
      });
      expect(online.status, written).toBe(201);
    }

    // Logged in: the account phone is blocked even when the parcel goes to another number.
    const otherPhone = newPhone();
    const elsewhere = await place(account.b, {
      items: [{ variantId: v.id, quantity: 1 }],
      shippingAddress: address(otherPhone),
      paymentMethod: 'cod',
      phoneVerificationToken: await checkoutToken(account.b, otherPhone),
    });
    expect(errorOf(elsewhere)).toEqual({ status: 403, code: 'COD_NOT_AVAILABLE' });
    await place(account.b, {
      items: [{ variantId: v.id, quantity: 1 }],
      shippingAddress: address(account.phone),
      paymentMethod: 'nagad',
    }).expect(201);
    const detail = await b.get(`/admin/customers/${account.userId}`).expect(200);
    expect(detail.body).toMatchObject({ codBlocked: true });

    // Unblock → COD works for the very next order.
    await b.del(`/admin/blocked-phones/${encodeURIComponent(`+88${account.phone}`)}`).expect(204);
    await place(account.b, {
      items: [{ variantId: v.id, quantity: 1 }],
      shippingAddress: address(account.phone),
      paymentMethod: 'cod',
    }).expect(201);
    expect(errorOf(await b.del(`/admin/blocked-phones/${account.phone}`))).toEqual({
      status: 404,
      code: 'NOT_FOUND',
    });
    const audit = await prisma.auditLog.findMany({
      where: { action: { startsWith: 'blocked_phone.' } },
    });
    expect(audit.length).toBeGreaterThanOrEqual(3);
    expect(JSON.stringify(audit.map((a) => [a.before, a.after]))).not.toContain(guestPhone);
  });
});

/* ─── Revive needs a live product (Q9) ───────────────────────────────────── */

describe('late payment revive', () => {
  for (const change of ['archived', 'variant deleted'] as const) {
    it(`expired order, product ${change} meanwhile → not revived, late payment refunded`, async () => {
      const v = await variant();
      const guest = await browser(app);
      const res = await place(guest, {
        items: [{ variantId: v.id, quantity: 1 }],
        shippingAddress: address(newPhone()),
        paymentMethod: 'bkash',
      }).expect(201);
      const { order, payment } = res.body as CreateOrderResponse;
      nowMs += 31 * 60_000;
      await mock.failNextVerifies(0);
      const expiry = app.get(
        (await import('../src/modules/payments/payment-expiry.service.js')).PaymentExpiryService,
      );
      expect(await expiry.expire(order.id)).toBe('expired');
      if (change === 'archived') {
        await prisma.product.update({ where: { id: v.productId }, data: { status: 'archived' } });
      } else {
        await prisma.productVariant.update({
          where: { id: v.id },
          data: { deletedAt: new Date(nowMs) },
        });
      }
      await pay(payment!.id);
      expect(await orderRow(order.id)).toMatchObject({
        status: 'cancelled',
        paymentStatus: 'paid',
      });
      const rows = await refundsOf(order.id);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ reason: 'late_payment', status: 'pending' });
      // Put the product back for later tests (pool entries are not reused anyway).
      await prisma.product.update({ where: { id: v.productId }, data: { status: 'active' } });
    });
  }
});
