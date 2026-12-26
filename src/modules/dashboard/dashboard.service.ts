import { Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';

import { validationException } from '../../core/errors/validation.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { InjectRedis } from '../../core/redis/redis.module.js';
import { type Clock, InjectClock } from '../../core/time/clock.js';
import { Prisma } from '../../generated/prisma/client.js';
import { SettingsService } from '../settings/settings.service.js';

/** Days are Asia/Dhaka calendar days (UTC+6, no DST): a day starts at 18:00 UTC the day before. */
export const DHAKA_OFFSET_MS = 6 * 3600_000;
export const DASHBOARD_CACHE_SECONDS = 60;
export const CUSTOM_RANGE_MAX_DAYS = 366;

/**
 * Refunds that do NOT reduce net revenue (CLAUDE.md B5b-3 note d): money that was never sales
 * (duplicate / late / mismatched / reviewed payments) and refunds of orders that were never
 * delivered (admin cancel, delivery failed). Only refunds of delivered/returned orders count.
 */
export const NOT_SALES_REFUNDS = [
  'duplicate_payment',
  'amount_mismatch',
  'late_payment',
  'review_refund',
  'admin_cancel',
  'delivery_failed',
];

export type RangeName = 'today' | '7d' | '30d' | 'custom';

export interface DashboardRange {
  from: string;
  to: string;
  days: number;
}

export interface DashboardCounts {
  range: DashboardRange & { timezone: 'Asia/Dhaka' };
  orders: {
    /** Orders created in the range, by current status. */
    byStatus: Record<string, number>;
    /** Created in the range, cancelled ones excluded. */
    placed: number;
    /** Delivered in the range (by delivery day; returned later included). */
    delivered: number;
  };
  actionQueue: {
    pendingOrders: number;
    refundsPending: number;
    refundsProcessing: number;
    paymentReviews: number;
    reviewsPending: number;
    lowStockVariants: number;
    openContactMessages: number;
  };
  /** Most units delivered in the range (orders still delivered, i.e. not returned). */
  topProducts: Array<{ productId: string; name: string; slug: string | null; units: number }>;
  daily: Array<{ date: string; placed: number; delivered: number }>;
  generatedAt: string;
}

/** Only with dashboard.revenue: every amount in poisha. */
export interface DashboardRevenue {
  /** Delivered sales − refunds of delivered/returned orders (by the day each happened). */
  net: number;
  deliveredSales: number;
  salesRefunds: number;
  /** net ÷ delivered orders, rounded (0 when none). */
  averageOrderValue: number;
  /** Created in the range, cancelled excluded. */
  booked: { count: number; total: number };
  /** Now: confirmed/packed/shipped cash-on-delivery orders (money not collected yet). */
  codOutstanding: { count: number; total: number };
  /** Now: paid online orders not delivered yet. */
  onlineCollectedUndelivered: { count: number; total: number };
  refunds: {
    /** Now: pending + processing. */
    openCount: number;
    openAmount: number;
    /** Every processed refund in the range (separate money included). */
    processedAmount: number;
  };
}

export type DashboardView = Omit<DashboardCounts, 'daily'> & {
  revenue?: DashboardRevenue;
  daily: Array<{ date: string; placed: number; delivered: number; netRevenue?: number }>;
};

/** "2027-01-05" → the UTC instant that Dhaka day starts. */
function dayStart(date: string): Date {
  return new Date(Date.parse(`${date}T00:00:00Z`) - DHAKA_OFFSET_MS);
}

function dhakaDate(at: Date): string {
  return new Date(at.getTime() + DHAKA_OFFSET_MS).toISOString().slice(0, 10);
}

function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * GET /admin/dashboard. Counts and the action queue need dashboard.read; every money figure
 * needs dashboard.revenue and is not even computed (nor cached) for anyone else. The cache key
 * says which of the two shapes it holds, so one role never gets another role's data.
 *
 * Every range query filters an indexed timestamp (orders.created_at, the partial
 * orders_delivered_at_idx, refunds_processed_at_idx); the "now" figures filter indexed statuses.
 */
@Injectable()
export class DashboardService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    @InjectRedis() private readonly redis: Redis,
    @InjectClock() private readonly clock: Clock,
  ) {}

  resolveRange(name: RangeName, from?: string, to?: string): DashboardRange {
    const today = dhakaDate(this.clock.now());
    if (name !== 'custom') {
      const days = name === 'today' ? 1 : name === '7d' ? 7 : 30;
      return { from: addDays(today, 1 - days), to: today, days };
    }
    if (!from || !DATE.test(from) || Number.isNaN(Date.parse(from))) {
      throw validationException([{ message: 'Use YYYY-MM-DD', path: ['from'] }]);
    }
    if (!to || !DATE.test(to) || Number.isNaN(Date.parse(to))) {
      throw validationException([{ message: 'Use YYYY-MM-DD', path: ['to'] }]);
    }
    const days = (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1;
    if (days < 1) throw validationException([{ message: 'Must not be before from', path: ['to'] }]);
    if (days > CUSTOM_RANGE_MAX_DAYS) {
      throw validationException([
        { message: `At most ${CUSTOM_RANGE_MAX_DAYS} days`, path: ['to'] },
      ]);
    }
    return { from, to, days };
  }

  async get(range: DashboardRange, withRevenue: boolean): Promise<DashboardView> {
    const key = `dashboard:v1:${withRevenue ? 'revenue' : 'counts'}:${range.from}:${range.to}`;
    const cached = await this.redis.get(key).catch(() => null);
    if (cached) return JSON.parse(cached) as DashboardView;
    const view = await this.compute(range, withRevenue);
    await this.redis.set(key, JSON.stringify(view), 'EX', DASHBOARD_CACHE_SECONDS).catch(() => {
      // The cache is an optimization only.
    });
    return view;
  }

  /** Exposed for the EXPLAIN test. */
  queries(range: DashboardRange, lowStockDefault: number) {
    const start = dayStart(range.from);
    const end = dayStart(addDays(range.to, 1));
    return {
      created: Prisma.sql`
        SELECT (created_at AT TIME ZONE 'Asia/Dhaka')::date::text AS day, status::text AS status,
               count(*)::int AS count, coalesce(sum(total), 0)::bigint AS total
        FROM orders WHERE created_at >= ${start} AND created_at < ${end}
        GROUP BY 1, 2`,
      delivered: Prisma.sql`
        SELECT (delivered_at AT TIME ZONE 'Asia/Dhaka')::date::text AS day,
               count(*)::int AS count, coalesce(sum(total), 0)::bigint AS total
        FROM orders
        WHERE delivered_at >= ${start} AND delivered_at < ${end}
          AND status IN ('delivered', 'returned')
        GROUP BY 1`,
      salesRefunds: Prisma.sql`
        SELECT (r.processed_at AT TIME ZONE 'Asia/Dhaka')::date::text AS day,
               coalesce(sum(r.amount), 0)::bigint AS total
        FROM refunds r JOIN orders o ON o.id = r.order_id
        WHERE r.status = 'processed' AND r.processed_at >= ${start} AND r.processed_at < ${end}
          AND o.delivered_at IS NOT NULL AND o.status IN ('delivered', 'returned')
          AND (r.reason IS NULL OR NOT (r.reason = ANY(${NOT_SALES_REFUNDS}::text[])))
        GROUP BY 1`,
      processedRefunds: Prisma.sql`
        SELECT coalesce(sum(amount), 0)::bigint AS total FROM refunds
        WHERE status = 'processed' AND processed_at >= ${start} AND processed_at < ${end}`,
      openMoney: Prisma.sql`
        SELECT
          count(*) FILTER (WHERE payment_method = 'cod'
                             AND status IN ('confirmed', 'packed', 'shipped'))::int AS cod_count,
          coalesce(sum(total) FILTER (WHERE payment_method = 'cod'
                             AND status IN ('confirmed', 'packed', 'shipped')), 0)::bigint AS cod_total,
          count(*) FILTER (WHERE payment_method <> 'cod' AND payment_status = 'paid')::int
            AS online_count,
          coalesce(sum(total) FILTER (WHERE payment_method <> 'cod' AND payment_status = 'paid'), 0)::bigint
            AS online_total
        FROM orders WHERE status IN ('pending', 'confirmed', 'packed', 'shipped')`,
      openRefunds: Prisma.sql`
        SELECT count(*) FILTER (WHERE status = 'pending')::int AS pending,
               count(*) FILTER (WHERE status = 'processing')::int AS processing,
               coalesce(sum(amount), 0)::bigint AS amount
        FROM refunds WHERE status IN ('pending', 'processing')`,
      queue: Prisma.sql`
        SELECT
          (SELECT count(*)::int FROM orders WHERE status = 'pending') AS pending_orders,
          (SELECT count(*)::int FROM payments
           WHERE review_reason IS NOT NULL AND review_resolved_at IS NULL) AS payment_reviews,
          (SELECT count(*)::int FROM reviews WHERE status = 'pending') AS reviews_pending,
          (SELECT count(*)::int FROM contact_messages WHERE status = 'open') AS open_contact,
          (SELECT count(*)::int FROM product_variants v JOIN products p ON p.id = v.product_id
           WHERE v.deleted_at IS NULL AND p.deleted_at IS NULL AND p.status = 'active'
             AND v.stock <= coalesce(v.low_stock_threshold, ${lowStockDefault})) AS low_stock`,
      // Driven by the delivered orders of the range (indexed), then each order's items by
      // order_id (OFFSET 0 keeps the subquery from being flattened into a hash join that reads
      // every order item).
      topProducts: Prisma.sql`
        SELECT oi.product_id::text AS product_id, min(oi.name) AS name, p.slug,
               sum(oi.quantity)::int AS units
        FROM orders o
        CROSS JOIN LATERAL (
          SELECT i.product_id, i.name, i.quantity FROM order_items i
          WHERE i.order_id = o.id OFFSET 0
        ) oi
        LEFT JOIN products p ON p.id = oi.product_id
        WHERE o.delivered_at >= ${start} AND o.delivered_at < ${end} AND o.status = 'delivered'
        GROUP BY oi.product_id, p.slug
        ORDER BY units DESC, oi.product_id
        LIMIT 10`,
    };
  }

  private async compute(range: DashboardRange, withRevenue: boolean): Promise<DashboardView> {
    const catalog = await this.settings.get('catalog');
    const q = this.queries(range, catalog.lowStockThreshold);
    type Day = { day: string; count: number; total: bigint };
    const [created, delivered, openRefunds, queueRows, top] = await Promise.all([
      this.prisma.$queryRaw<Array<Day & { status: string }>>(q.created),
      this.prisma.$queryRaw<Day[]>(q.delivered),
      this.prisma.$queryRaw<Array<{ pending: number; processing: number; amount: bigint }>>(
        q.openRefunds,
      ),
      this.prisma.$queryRaw<
        Array<{
          pending_orders: number;
          payment_reviews: number;
          reviews_pending: number;
          open_contact: number;
          low_stock: number;
        }>
      >(q.queue),
      this.prisma.$queryRaw<
        Array<{ product_id: string; name: string; slug: string | null; units: number }>
      >(q.topProducts),
    ]);

    const byStatus: Record<string, number> = {};
    const placedByDay = new Map<string, number>();
    let placed = 0;
    let bookedTotal = 0;
    for (const row of created) {
      byStatus[row.status] = (byStatus[row.status] ?? 0) + row.count;
      if (row.status === 'cancelled') continue;
      placed += row.count;
      bookedTotal += Number(row.total);
      placedByDay.set(row.day, (placedByDay.get(row.day) ?? 0) + row.count);
    }
    const deliveredByDay = new Map(delivered.map((row) => [row.day, row]));
    const deliveredCount = delivered.reduce((sum, row) => sum + row.count, 0);
    const refunds = openRefunds[0]!;
    const queue = queueRows[0]!;

    const days = Array.from({ length: range.days }, (_, i) => addDays(range.from, i));
    const view: DashboardView = {
      range: { ...range, timezone: 'Asia/Dhaka' },
      orders: { byStatus, placed, delivered: deliveredCount },
      actionQueue: {
        pendingOrders: queue.pending_orders,
        refundsPending: refunds.pending,
        refundsProcessing: refunds.processing,
        paymentReviews: queue.payment_reviews,
        reviewsPending: queue.reviews_pending,
        lowStockVariants: queue.low_stock,
        openContactMessages: queue.open_contact,
      },
      topProducts: top.map((row) => ({
        productId: row.product_id,
        name: row.name,
        slug: row.slug,
        units: row.units,
      })),
      daily: days.map((date) => ({
        date,
        placed: placedByDay.get(date) ?? 0,
        delivered: deliveredByDay.get(date)?.count ?? 0,
      })),
      generatedAt: this.clock.now().toISOString(),
    };
    if (!withRevenue) return view;

    const [salesRefunds, processed, open] = await Promise.all([
      this.prisma.$queryRaw<Array<{ day: string; total: bigint }>>(q.salesRefunds),
      this.prisma.$queryRaw<Array<{ total: bigint }>>(q.processedRefunds),
      this.prisma.$queryRaw<
        Array<{ cod_count: number; cod_total: bigint; online_count: number; online_total: bigint }>
      >(q.openMoney),
    ]);
    const refundByDay = new Map(salesRefunds.map((row) => [row.day, Number(row.total)]));
    const deliveredSales = delivered.reduce((sum, row) => sum + Number(row.total), 0);
    const refunded = salesRefunds.reduce((sum, row) => sum + Number(row.total), 0);
    const net = deliveredSales - refunded;
    const money = open[0]!;
    view.revenue = {
      net,
      deliveredSales,
      salesRefunds: refunded,
      averageOrderValue: deliveredCount ? Math.round(net / deliveredCount) : 0,
      booked: { count: placed, total: bookedTotal },
      codOutstanding: { count: money.cod_count, total: Number(money.cod_total) },
      onlineCollectedUndelivered: {
        count: money.online_count,
        total: Number(money.online_total),
      },
      refunds: {
        openCount: refunds.pending + refunds.processing,
        openAmount: Number(refunds.amount),
        processedAmount: Number(processed[0]?.total ?? 0),
      },
    };
    view.daily = view.daily.map((day) => ({
      ...day,
      netRevenue:
        Number(deliveredByDay.get(day.date)?.total ?? 0) - (refundByDay.get(day.date) ?? 0),
    }));
    return view;
  }
}
