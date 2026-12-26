import { randomUUID } from 'node:crypto';

import type { NestExpressApplication } from '@nestjs/platform-express';
import { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { seedDemo } from '../prisma/seed/demo.js';
import { createApp } from '../src/bootstrap.js';
import { Prisma, type PrismaClient } from '../src/generated/prisma/client.js';
import {
  DashboardService,
  type DashboardView,
} from '../src/modules/dashboard/dashboard.service.js';
import { loggedInAdmin } from './helpers/admin.js';
import { createTestPrisma, truncateAll } from './helpers/db.js';
import { testEnv } from './helpers/test-env.js';

const START = Date.parse('2027-02-01T06:00:00.000Z');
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
let templateOrderId: string;

const report = (name: string, value: unknown) => {
  if (process.env.ORDERS_REPORT) {
    process.stdout.write(`[dashboard] ${name}: ${JSON.stringify(value)}\n`);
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
  templateOrderId = (await prisma.order.findFirstOrThrow({ orderBy: { id: 'asc' } })).id;
}, 120_000);

beforeEach(async () => {
  await redis.flushdb();
  nowMs += 3600_000;
});

afterAll(async () => {
  await app?.close();
  await redis?.quit();
  await prisma?.$disconnect();
});

/* ─── Fixtures ─── */

/** Noon in Dhaka on a calendar day ("2025-03-10") as a UTC instant. */
const dhakaNoon = (day: string) => new Date(`${day}T06:00:00.000Z`);

let orderCounter = 0;
interface OrderFixture {
  status: 'pending' | 'confirmed' | 'packed' | 'shipped' | 'delivered' | 'cancelled' | 'returned';
  paymentMethod?: 'cod' | 'bkash';
  paymentStatus?: 'unpaid' | 'paid' | 'refunded';
  total?: number;
  createdAt: Date;
  deliveredAt?: Date | null;
  returnedAt?: Date | null;
  returnReason?: 'delivery_failed' | 'customer_return' | null;
  cancelledAt?: Date | null;
}

/** A copy of a seeded order with these fields (money: subtotal = total, no discounts/fees). */
async function order(f: OrderFixture): Promise<string> {
  const id = randomUUID();
  const total = f.total ?? 100_000;
  const overrides = {
    id,
    order_number: `TST-${++orderCounter}-${Date.now().toString(36)}`,
    status: f.status,
    payment_method: f.paymentMethod ?? 'cod',
    payment_status: f.paymentStatus ?? 'unpaid',
    subtotal: total,
    item_discount: 0,
    shipping_fee: 0,
    shipping_discount: 0,
    total,
    coupon_id: null,
    coupon_code: null,
    created_at: f.createdAt.toISOString(),
    updated_at: f.createdAt.toISOString(),
    delivered_at: f.deliveredAt?.toISOString() ?? null,
    returned_at: f.returnedAt?.toISOString() ?? null,
    return_reason: f.returnReason ?? null,
    cancelled_at: f.cancelledAt?.toISOString() ?? null,
    cancelled_reason: f.cancelledAt ? 'admin:other' : null,
    payment_due_at: null,
    version: 1,
  };
  await prisma.$executeRaw`
    INSERT INTO orders
    SELECT * FROM jsonb_populate_record(
      NULL::orders,
      (SELECT to_jsonb(o) FROM orders o WHERE o.id = ${templateOrderId}::uuid)
        || ${JSON.stringify(overrides)}::jsonb)`;
  return id;
}

async function refund(orderId: string, amount: number, reason: string, processedAt: Date) {
  await prisma.refund.create({
    data: {
      orderId,
      amount,
      method: 'bkash',
      mode: 'manual',
      status: 'processed',
      processedAt,
      reference: `REF-${randomUUID().slice(0, 8)}`,
      reason,
    },
  });
}

type Role = 'admin' | 'manager' | 'editor' | 'order_handler';
async function dashboard(role: Role, from: string, to: string): Promise<DashboardView> {
  const { b } = await loggedInAdmin(app, prisma, role, stepClock);
  const res = await b.get(`/admin/dashboard?range=custom&from=${from}&to=${to}`).expect(200);
  return res.body as DashboardView;
}

/* ─── Net revenue (CLAUDE.md note d) ─── */

describe('Net revenue', () => {
  const T = 100_000;

  it('normal delivered order: counted on its delivery day', async () => {
    await order({
      status: 'delivered',
      createdAt: dhakaNoon('2025-03-01'),
      deliveredAt: dhakaNoon('2025-03-02'),
    });
    const view = await dashboard('admin', '2025-03-02', '2025-03-02');
    expect(view.revenue).toMatchObject({ net: T, deliveredSales: T, salesRefunds: 0 });
    expect(view.revenue!.averageOrderValue).toBe(T);
    expect(view.orders.delivered).toBe(1);
  });

  it('partial refund of a delivered order: subtracted', async () => {
    const id = await order({
      status: 'delivered',
      paymentMethod: 'bkash',
      paymentStatus: 'paid',
      createdAt: dhakaNoon('2025-03-04'),
      deliveredAt: dhakaNoon('2025-03-04'),
    });
    await refund(id, 30_000, 'partial_return', dhakaNoon('2025-03-04'));
    const view = await dashboard('admin', '2025-03-04', '2025-03-04');
    expect(view.revenue).toMatchObject({ net: 70_000, deliveredSales: T, salesRefunds: 30_000 });
  });

  it('returned order: the sale on its delivery day, the refund on its own day', async () => {
    const id = await order({
      status: 'returned',
      createdAt: dhakaNoon('2025-03-06'),
      deliveredAt: dhakaNoon('2025-03-06'),
      returnedAt: dhakaNoon('2025-03-08'),
      returnReason: 'customer_return',
    });
    await refund(id, T, 'customer_return', dhakaNoon('2025-03-08'));
    const both = await dashboard('admin', '2025-03-06', '2025-03-08');
    expect(both.revenue).toMatchObject({ net: 0, deliveredSales: T, salesRefunds: T });
    expect(both.daily).toEqual([
      { date: '2025-03-06', placed: 1, delivered: 1, netRevenue: T },
      { date: '2025-03-07', placed: 0, delivered: 0, netRevenue: 0 },
      { date: '2025-03-08', placed: 0, delivered: 0, netRevenue: -T },
    ]);
    expect((await dashboard('admin', '2025-03-06', '2025-03-06')).revenue!.net).toBe(T);
    expect((await dashboard('admin', '2025-03-08', '2025-03-08')).revenue!.net).toBe(-T);
  });

  it.each([['duplicate_payment'], ['amount_mismatch']])(
    '%s refund on a delivered order: not subtracted',
    async (reason) => {
      const day = reason === 'duplicate_payment' ? '2025-03-10' : '2025-03-12';
      const id = await order({
        status: 'delivered',
        paymentMethod: 'bkash',
        paymentStatus: 'paid',
        createdAt: dhakaNoon(day),
        deliveredAt: dhakaNoon(day),
      });
      await refund(id, T, reason, dhakaNoon(day));
      const view = await dashboard('admin', day, day);
      expect(view.revenue).toMatchObject({ net: T, deliveredSales: T, salesRefunds: 0 });
      expect(view.revenue!.refunds.processedAmount).toBe(T);
    },
  );

  it.each([
    ['late_payment', '2025-03-14', 'cancelled'],
    ['admin_cancel', '2025-03-16', 'cancelled'],
    ['delivery_failed', '2025-03-18', 'returned'],
  ] as const)(
    '%s refund (order never delivered): no sale, nothing subtracted',
    async (reason, day, status) => {
      const id = await order({
        status,
        paymentMethod: 'bkash',
        paymentStatus: 'paid',
        createdAt: dhakaNoon(day),
        cancelledAt: status === 'cancelled' ? dhakaNoon(day) : null,
        returnedAt: status === 'returned' ? dhakaNoon(day) : null,
        returnReason: status === 'returned' ? 'delivery_failed' : null,
      });
      await refund(id, T, reason, dhakaNoon(day));
      const view = await dashboard('admin', day, day);
      expect(view.revenue).toMatchObject({ net: 0, deliveredSales: 0, salesRefunds: 0 });
      expect(view.revenue!.refunds.processedAmount).toBe(T);
      expect(view.orders.delivered).toBe(0);
    },
  );

  it('Dhaka midnight: 17:59 UTC is the previous day, 18:00 UTC the next', async () => {
    await order({
      status: 'delivered',
      createdAt: new Date('2025-03-20T17:59:00Z'),
      deliveredAt: new Date('2025-03-20T17:59:00Z'),
      total: 11_100,
    });
    await order({
      status: 'delivered',
      createdAt: new Date('2025-03-20T18:00:00Z'),
      deliveredAt: new Date('2025-03-20T18:00:00Z'),
      total: 22_200,
    });
    const view = await dashboard('admin', '2025-03-20', '2025-03-21');
    expect(view.daily.map((d) => [d.date, d.netRevenue])).toEqual([
      ['2025-03-20', 11_100],
      ['2025-03-21', 22_200],
    ]);
  });

  it('booked, COD outstanding, online collected not delivered', async () => {
    const day = '2025-03-24';
    await order({ status: 'confirmed', createdAt: dhakaNoon(day), total: 10_000 });
    await order({ status: 'shipped', createdAt: dhakaNoon(day), total: 20_000 });
    await order({
      status: 'pending',
      paymentMethod: 'bkash',
      paymentStatus: 'paid',
      createdAt: dhakaNoon(day),
      total: 30_000,
    });
    await order({
      status: 'cancelled',
      createdAt: dhakaNoon(day),
      cancelledAt: dhakaNoon(day),
      total: 40_000,
    });
    const view = await dashboard('admin', day, day);
    expect(view.revenue!.booked).toEqual({ count: 3, total: 60_000 });
    expect(view.orders.byStatus).toEqual({ confirmed: 1, shipped: 1, pending: 1, cancelled: 1 });
    // "Now" figures include every open order (seeded demo orders too): compare with SQL.
    const [cod] = await prisma.$queryRaw<Array<{ count: number; total: bigint }>>`
      SELECT count(*)::int AS count, coalesce(sum(total), 0)::bigint AS total FROM orders
      WHERE payment_method = 'cod' AND status IN ('confirmed', 'packed', 'shipped')`;
    expect(view.revenue!.codOutstanding).toEqual({ count: cod!.count, total: Number(cod!.total) });
    const [online] = await prisma.$queryRaw<Array<{ count: number; total: bigint }>>`
      SELECT count(*)::int AS count, coalesce(sum(total), 0)::bigint AS total FROM orders
      WHERE payment_method <> 'cod' AND payment_status = 'paid'
        AND status IN ('pending', 'confirmed', 'packed', 'shipped')`;
    expect(view.revenue!.onlineCollectedUndelivered).toEqual({
      count: online!.count,
      total: Number(online!.total),
    });
  });
});

/* ─── Permissions and cache ─── */

const MONEY_KEY = /revenue|sales|total|amount|net|value|refund(ed)?$/i;
function moneyKeys(value: unknown, path = ''): string[] {
  if (Array.isArray(value)) return value.flatMap((v, i) => moneyKeys(v, `${path}[${i}]`));
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([key, inner]) => [
      ...(MONEY_KEY.test(key) && !/^refunds(Pending|Processing)$/.test(key)
        ? [`${path}.${key}`]
        : []),
      ...moneyKeys(inner, `${path}.${key}`),
    ]);
  }
  return [];
}

describe('Dashboard permissions', () => {
  it('order_handler and editor get counts only — no money field anywhere; cache never mixes them', async () => {
    const day = '2025-04-01';
    await order({ status: 'delivered', createdAt: dhakaNoon(day), deliveredAt: dhakaNoon(day) });
    // Admin first: the revenue shape is cached; the handler must still get the counts shape.
    const adminView = await dashboard('admin', day, day);
    expect(adminView.revenue?.net).toBe(100_000);
    for (const role of ['order_handler', 'editor'] as const) {
      const view = await dashboard(role, day, day);
      expect(view.revenue).toBeUndefined();
      expect(moneyKeys(view)).toEqual([]);
      expect(view.orders.delivered).toBe(1);
      expect(view.actionQueue).toBeDefined();
    }
    // Handler first on a new range, then manager (has dashboard.revenue): gets money.
    const handlerFirst = await dashboard('order_handler', '2025-04-02', '2025-04-02');
    expect(handlerFirst.revenue).toBeUndefined();
    const manager = await dashboard('manager', '2025-04-02', '2025-04-02');
    expect(manager.revenue).toBeDefined();
    expect(manager.daily[0]).toHaveProperty('netRevenue');
  });

  it('range validation', async () => {
    const { b } = await loggedInAdmin(app, prisma, 'admin', stepClock);
    for (const query of [
      'range=custom&from=2025-01-02&to=2025-01-01',
      'range=custom&from=2024-01-01&to=2025-06-01',
      'range=custom&from=bad&to=2025-01-01',
      'range=year',
    ]) {
      expect((await b.get(`/admin/dashboard?${query}`)).status, query).toBe(422);
    }
    const today = (await b.get('/admin/dashboard?range=today').expect(200)).body as DashboardView;
    expect(today.range.days).toBe(1);
    expect(today.daily).toHaveLength(1);
    expect(((await b.get('/admin/dashboard').expect(200)).body as DashboardView).range.days).toBe(
      7,
    );
  });
});

/* ─── 50k orders ─── */

/** "Node Type Relation" of every plan node that reads a table (EXPLAIN FORMAT JSON). */
function scanNodes(plan: unknown): string[] {
  const out: string[] = [];
  const walk = (node: unknown) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== 'object') return;
    const n = node as Record<string, unknown>;
    if (typeof n['Relation Name'] === 'string') {
      out.push(`${String(n['Node Type'])} ${n['Relation Name']}`);
    }
    walk(n.Plan);
    walk(n.Plans);
  };
  walk(plan);
  return out;
}

describe('Dashboard at 50k orders', () => {
  it('no sequential scan of orders/refunds/order_items/payments; the uncached call stays < 500 ms', async () => {
    const [template] = await prisma.$queryRaw<Array<{ id: string }>>`
      SELECT oi.id FROM order_items oi ORDER BY oi.id LIMIT 1`;
    const started = Date.now();
    // 50k orders over 2022–2024: 80 % delivered (2 days later), 10 % cancelled, 5 % returned,
    // 5 % open; one item each; 2.5k processed refunds; 25k payments.
    await prisma.$executeRaw`
      INSERT INTO orders
      SELECT r.* FROM generate_series(1, 50000) AS g(n)
      CROSS JOIN LATERAL (
        SELECT timestamptz '2022-01-01 00:00Z' + (g.n * interval '1891 seconds') AS created,
               CASE WHEN g.n % 20 < 16 THEN 'delivered' WHEN g.n % 20 < 18 THEN 'cancelled'
                    WHEN g.n % 20 = 18 THEN 'returned' ELSE 'confirmed' END AS status
      ) s
      CROSS JOIN LATERAL jsonb_populate_record(
        NULL::orders,
        (SELECT to_jsonb(o) FROM orders o WHERE o.id = ${templateOrderId}::uuid)
          || jsonb_build_object(
               'id', uuidv7(), 'order_number', 'BULK-' || g.n, 'status', s.status,
               'payment_method', 'cod', 'payment_status',
               CASE WHEN s.status = 'delivered' OR s.status = 'returned' THEN 'paid' ELSE 'unpaid' END,
               'subtotal', 50000 + g.n % 1000, 'item_discount', 0, 'shipping_fee', 0,
               'shipping_discount', 0, 'total', 50000 + g.n % 1000, 'coupon_id', NULL,
               'coupon_code', NULL, 'created_at', s.created, 'updated_at', s.created,
               'delivered_at', CASE WHEN s.status IN ('delivered', 'returned')
                                    THEN s.created + interval '2 days' END,
               'returned_at', CASE WHEN s.status = 'returned' THEN s.created + interval '5 days' END,
               'return_reason', CASE WHEN s.status = 'returned' THEN 'customer_return' END,
               'cancelled_at', CASE WHEN s.status = 'cancelled' THEN s.created END,
               'cancelled_reason', CASE WHEN s.status = 'cancelled' THEN 'admin:other' END,
               'payment_due_at', NULL, 'version', 1)) r`;
    await prisma.$executeRaw`
      INSERT INTO order_items
      SELECT r.* FROM orders o
      CROSS JOIN LATERAL jsonb_populate_record(
        NULL::order_items,
        (SELECT to_jsonb(i) FROM order_items i WHERE i.id = ${template!.id}::uuid)
          || jsonb_build_object('id', uuidv7(), 'order_id', o.id)) r
      WHERE o.order_number LIKE 'BULK-%'`;
    await prisma.$executeRaw`
      INSERT INTO refunds (order_id, amount, method, mode, status, processed_at, reference, reason,
                           created_at, updated_at)
      SELECT o.id, 10000, 'bkash', 'manual', 'processed', o.returned_at, 'BULK', 'customer_return',
             o.returned_at, o.returned_at
      FROM orders o WHERE o.order_number LIKE 'BULK-%' AND o.status = 'returned'`;
    // Payments for every 2nd bulk order (25k); 3 of them wait for staff review.
    await prisma.$executeRaw`
      INSERT INTO payments (order_id, method, gateway, session_id, amount, created_at, updated_at,
                            review_reason)
      SELECT o.id, 'bkash', 'mock', 'bulk-' || o.order_number, o.total, o.created_at, o.created_at,
             CASE WHEN o.order_number IN ('BULK-2', 'BULK-4', 'BULK-6') THEN 'txn_conflict' END
      FROM orders o
      WHERE o.order_number LIKE 'BULK-%' AND substring(o.order_number, 6)::int % 2 = 0`;
    await prisma.$executeRawUnsafe('ANALYZE orders, order_items, refunds, payments');
    report('fixture ms', Date.now() - started);
    expect(await prisma.order.count()).toBeGreaterThan(50_000);

    const service = app.get(DashboardService);
    const queries = service.queries({ from: '2024-06-01', to: '2024-06-30', days: 30 }, 5);
    const plans: Record<string, string[]> = {};
    for (const [name, sql] of Object.entries(queries)) {
      const rows = await prisma.$queryRaw<Array<{ 'QUERY PLAN': unknown }>>(
        Prisma.sql`EXPLAIN (FORMAT JSON) ${sql}`,
      );
      const scans = scanNodes(rows[0]!['QUERY PLAN']);
      plans[name] = scans;
      const seq = scans.filter((s) => /^Seq Scan (orders|refunds|order_items|payments)$/.test(s));
      expect(seq, `${name}: ${scans.join(', ')}`).toEqual([]);
    }
    report('plans', plans);

    await redis.flushdb();
    const { b } = await loggedInAdmin(app, prisma, 'admin', stepClock);
    const t0 = performance.now();
    const view = (
      await b.get('/admin/dashboard?range=custom&from=2024-06-01&to=2024-06-30').expect(200)
    ).body as DashboardView;
    const ms = performance.now() - t0;
    report('dashboard ms', Math.round(ms));
    expect(view.orders.delivered).toBeGreaterThan(1000);
    expect(ms).toBeLessThan(500);
  }, 300_000);
});
