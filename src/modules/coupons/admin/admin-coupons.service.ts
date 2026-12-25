import { Injectable } from '@nestjs/common';
import { z } from 'zod';

import { iso } from '../../../contract/mappers.js';
import type { Paginated } from '../../../contract/types/index.js';
import { AppException } from '../../../core/errors/app-exception.js';
import { ErrorCode } from '../../../core/errors/error-codes.js';
import { validationException } from '../../../core/errors/validation.js';
import { type PageRequest, paginated } from '../../../core/http/pagination.js';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import { type Clock, InjectClock } from '../../../core/time/clock.js';
import type { Coupon, Prisma } from '../../../generated/prisma/client.js';
import { type AuditActor, AuditService } from '../../audit-log/audit.service.js';

type Tx = Prisma.TransactionClient;

/* ─── Input ───────────────────────────────────────────────────────────────── */

/** Poisha, whole taka (catches a taka value typed by mistake), within [min, max]. */
const poisha = (min: number, max: number) =>
  z
    .number()
    .int()
    .refine((v) => v % 100 === 0, {
      error: 'Amounts are in poisha and whole taka (৳100 = 10000)',
    })
    .refine((v) => v >= min && v <= max, {
      error: `Must be between ${min} and ${max} poisha`,
    });

const MAX_AMOUNT = 10_000_000; // ৳100,000
const code = z
  .string()
  .trim()
  .transform((v) => v.toUpperCase())
  .pipe(
    z.string().regex(/^[A-Z0-9][A-Z0-9_-]{2,31}$/, {
      error: '3–32 letters, digits, - or _ (case does not matter)',
    }),
  );
const plain = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    // eslint-disable-next-line no-control-regex -- plain text: control characters removed
    .transform((v) => v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ''));

const fields = {
  code,
  description: plain(200),
  type: z.enum(['percentage', 'fixed', 'free_shipping']),
  /** percentage: whole percent 1–100; fixed: poisha; free_shipping: 0. */
  value: z.number().int().min(0),
  minOrderAmount: poisha(0, MAX_AMOUNT),
  /** Required for percentage (poisha cap), forbidden otherwise. */
  maxDiscount: poisha(100, MAX_AMOUNT).nullable(),
  startsAt: z.iso.datetime({ offset: true }).transform((v) => new Date(v)),
  endsAt: z.iso
    .datetime({ offset: true })
    .transform((v) => new Date(v))
    .nullable(),
  usageLimit: z.number().int().min(1).max(10_000_000).nullable(),
  perCustomerLimit: z.number().int().min(1).max(1000).nullable(),
  firstOrderOnly: z.boolean(),
  isActive: z.boolean(),
};

export const createCouponSchema = z.strictObject({
  ...fields,
  minOrderAmount: fields.minOrderAmount.default(0),
  maxDiscount: fields.maxDiscount.optional().default(null),
  endsAt: fields.endsAt.optional().default(null),
  usageLimit: fields.usageLimit.optional().default(null),
  perCustomerLimit: fields.perCustomerLimit.optional().default(null),
  firstOrderOnly: fields.firstOrderOnly.default(false),
  isActive: fields.isActive.default(true),
});
export const updateCouponSchema = z
  .strictObject(fields)
  .partial()
  .extend({ version: z.number().int().positive() });
export const versionSchema = z.strictObject({ version: z.number().int().positive() });

type CouponFields = z.output<z.ZodObject<typeof fields>>;

/** Cross-field rules (create, and an update merged onto the stored coupon). */
function assertRules(c: CouponFields, usedCount: number): void {
  const issues: Array<{ message: string; path: string[] }> = [];
  if (c.type === 'percentage' && (c.value < 1 || c.value > 100)) {
    issues.push({ message: 'A percentage is 1–100', path: ['value'] });
  }
  if (c.type === 'fixed' && (c.value < 100 || c.value > MAX_AMOUNT || c.value % 100 !== 0)) {
    issues.push({
      message: `A fixed discount is poisha, whole taka, 100–${MAX_AMOUNT} (৳1–৳100,000)`,
      path: ['value'],
    });
  }
  if (c.type === 'free_shipping' && c.value !== 0) {
    issues.push({ message: 'Free shipping has value 0', path: ['value'] });
  }
  if (c.type === 'percentage' && c.maxDiscount === null) {
    issues.push({ message: 'A percentage coupon needs a maximum discount', path: ['maxDiscount'] });
  }
  if (c.type !== 'percentage' && c.maxDiscount !== null) {
    issues.push({ message: 'Only percentage coupons have a maximum', path: ['maxDiscount'] });
  }
  if (c.endsAt && c.endsAt.getTime() <= c.startsAt.getTime()) {
    issues.push({ message: 'Must be after the start', path: ['endsAt'] });
  }
  if (c.usageLimit !== null && c.perCustomerLimit !== null && c.perCustomerLimit > c.usageLimit) {
    issues.push({ message: 'Cannot exceed the usage limit', path: ['perCustomerLimit'] });
  }
  if (c.usageLimit !== null && c.usageLimit < usedCount) {
    issues.push({
      message: `Already used ${usedCount} times; the limit cannot be lower`,
      path: ['usageLimit'],
    });
  }
  if (issues.length) throw validationException(issues);
}

/* ─── Errors ──────────────────────────────────────────────────────────────── */

const notFound = () => new AppException(404, ErrorCode.COUPON_NOT_FOUND, 'Coupon not found.');
const codeTaken = () =>
  new AppException(409, ErrorCode.COUPON_CODE_TAKEN, 'This coupon code is already taken.');
const inUse = (what: string) =>
  new AppException(
    409,
    ErrorCode.COUPON_IN_USE,
    `This coupon has been used, so its ${what}. Deactivate it and create a new one instead.`,
  );
const versionConflict = (currentVersion: number) =>
  new AppException(
    409,
    ErrorCode.VERSION_CONFLICT,
    'This coupon changed since you loaded it. Reload and try again.',
    { currentVersion },
  );
const isUniqueViolation = (error: unknown) =>
  typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'P2002';

/* ─── View ────────────────────────────────────────────────────────────────── */

export interface AdminCouponView {
  id: string;
  code: string;
  description: string;
  type: string;
  value: number;
  minOrderAmount: number;
  maxDiscount: number | null;
  startsAt: string;
  endsAt: string | null;
  usageLimit: number | null;
  usedCount: number;
  perCustomerLimit: number | null;
  firstOrderOnly: boolean;
  isActive: boolean;
  /** scheduled | active | expired | inactive | exhausted (for the list badge). */
  state: string;
  /** Used at least once: code, type and value are fixed, delete is refused. */
  locked: boolean;
  version: number;
  createdAt: string;
  updatedAt: string;
}

function stateOf(c: Coupon, now: Date): string {
  if (!c.isActive) return 'inactive';
  if (c.startsAt > now) return 'scheduled';
  if (c.endsAt && c.endsAt <= now) return 'expired';
  if (c.usageLimit !== null && c.usedCount >= c.usageLimit) return 'exhausted';
  return 'active';
}

/**
 * Staff coupons (B5b-2). Every write locks the coupon row (FOR UPDATE) and checks the version
 * the form loaded; the change and its audit row share the transaction. Order create claims a
 * use with a conditional UPDATE on the same row, so a staff edit and an order serialize:
 * a lowered usage limit is never below used_count (also a DB CHECK) and an order placed
 * meanwhile keeps the rules it was priced with or fails cleanly (COUPON_INVALID /
 * COUPON_LIMIT_REACHED). The version counts staff edits only (claims do not bump it).
 * Used coupons keep code, type and value (COUPON_IN_USE) and are never deleted.
 */
@Injectable()
export class AdminCouponsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @InjectClock() private readonly clock: Clock,
  ) {}

  async list(
    filters: { q?: string; state?: string },
    page: PageRequest,
  ): Promise<Paginated<AdminCouponView>> {
    const now = this.clock.now();
    const and: Prisma.CouponWhereInput[] = [{ deletedAt: null }];
    if (filters.q) and.push({ code: { contains: filters.q.trim(), mode: 'insensitive' } });
    switch (filters.state) {
      case 'inactive':
        and.push({ isActive: false });
        break;
      case 'scheduled':
        and.push({ isActive: true, startsAt: { gt: now } });
        break;
      case 'expired':
        and.push({ isActive: true, endsAt: { lte: now } });
        break;
      case 'active':
        and.push({
          isActive: true,
          startsAt: { lte: now },
          OR: [{ endsAt: null }, { endsAt: { gt: now } }],
        });
        break;
    }
    const where: Prisma.CouponWhereInput = { AND: and };
    const [rows, total] = await Promise.all([
      this.prisma.coupon.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: page.offset,
        take: page.pageSize,
      }),
      this.prisma.coupon.count({ where }),
    ]);
    return paginated(
      await Promise.all(rows.map((r) => this.toView(this.prisma, r, now))),
      total,
      page,
    );
  }

  /** Detail with usage stats (live redemptions, discount given, orders by status). */
  async get(id: string) {
    const row = await this.prisma.coupon.findFirst({ where: { id, deletedAt: null } });
    if (!row) throw notFound();
    const [stats] = await this.prisma.$queryRaw<
      Array<{ redemptions: number; discount: number; cancelled_orders: number }>
    >`
      SELECT
        (SELECT count(*)::int FROM coupon_redemptions WHERE coupon_id = ${id}::uuid) AS redemptions,
        (SELECT coalesce(sum(discount_amount), 0)::int FROM coupon_redemptions
          WHERE coupon_id = ${id}::uuid) AS discount,
        (SELECT count(*)::int FROM orders WHERE coupon_id = ${id}::uuid AND status = 'cancelled')
          AS cancelled_orders`;
    return {
      ...(await this.toView(this.prisma, row, this.clock.now())),
      stats: {
        liveRedemptions: stats?.redemptions ?? 0,
        discountGiven: stats?.discount ?? 0,
        cancelledOrders: stats?.cancelled_orders ?? 0,
      },
    };
  }

  async create(actor: AuditActor, input: z.output<typeof createCouponSchema>) {
    assertRules(input, 0);
    const now = this.clock.now();
    const created = await this.write(async (tx) => {
      const row = await tx.coupon.create({
        data: { ...input, createdAt: now, updatedAt: now },
      });
      await this.audit.record(tx, actor, {
        action: 'coupon.created',
        entityType: 'coupon',
        entityId: row.id,
        after: snapshot(row),
      });
      return row;
    });
    return this.get(created.id);
  }

  async update(actor: AuditActor, id: string, input: { version: number } & Partial<CouponFields>) {
    const { version, ...changes } = input;
    await this.write(async (tx) => {
      const row = await this.lock(tx, id, version);
      const merged: CouponFields = {
        code: row.code.toUpperCase(),
        description: row.description,
        type: row.type,
        value: row.value,
        minOrderAmount: row.minOrderAmount,
        maxDiscount: row.maxDiscount,
        startsAt: row.startsAt,
        endsAt: row.endsAt,
        usageLimit: row.usageLimit,
        perCustomerLimit: row.perCustomerLimit,
        firstOrderOnly: row.firstOrderOnly,
        isActive: row.isActive,
        ...stripUndefined(changes),
      };
      const used = await this.used(tx, row);
      if (used) {
        if (merged.code !== row.code.toUpperCase()) throw inUse('code cannot change');
        if (merged.type !== row.type || merged.value !== row.value) {
          throw inUse('type and value cannot change');
        }
      }
      assertRules(merged, row.usedCount);
      const updated = await tx.coupon.update({
        where: { id },
        data: { ...merged, updatedAt: this.clock.now() },
      });
      await this.audit.record(tx, actor, {
        action: 'coupon.updated',
        entityType: 'coupon',
        entityId: id,
        before: snapshot(row),
        after: snapshot(updated),
      });
    });
    return this.get(id);
  }

  async deactivate(actor: AuditActor, id: string, version: number) {
    await this.write(async (tx) => {
      const row = await this.lock(tx, id, version);
      if (!row.isActive) return;
      await tx.coupon.update({
        where: { id },
        data: { isActive: false, updatedAt: this.clock.now() },
      });
      await this.audit.record(tx, actor, {
        action: 'coupon.deactivated',
        entityType: 'coupon',
        entityId: id,
        before: { isActive: true },
        after: { isActive: false },
      });
    });
    return this.get(id);
  }

  /** Soft delete; only a coupon nobody ever used (else deactivate). Its code stays reserved. */
  async remove(actor: AuditActor, id: string, version: number): Promise<void> {
    await this.write(async (tx) => {
      const row = await this.lock(tx, id, version);
      if (await this.used(tx, row)) throw inUse('history must stay; it cannot be deleted');
      await tx.coupon.update({
        where: { id },
        data: { deletedAt: this.clock.now(), isActive: false, updatedAt: this.clock.now() },
      });
      await this.audit.record(tx, actor, {
        action: 'coupon.deleted',
        entityType: 'coupon',
        entityId: id,
        before: snapshot(row),
      });
    });
  }

  /* ─── Internals ─── */

  private async lock(tx: Tx, id: string, version: number): Promise<Coupon> {
    const [locked] = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM coupons WHERE id = ${id}::uuid AND deleted_at IS NULL FOR UPDATE`;
    if (!locked) throw notFound();
    const row = await tx.coupon.findUniqueOrThrow({ where: { id } });
    if (row.version !== version) throw versionConflict(row.version);
    return row;
  }

  /** Ever used: a use counted, a redemption, or an order (also cancelled ones) naming it. */
  private async used(db: Tx | PrismaService, row: Coupon): Promise<boolean> {
    if (row.usedCount > 0) return true;
    const [r] = await db.$queryRaw<Array<{ used: boolean }>>`
      SELECT EXISTS (SELECT 1 FROM coupon_redemptions WHERE coupon_id = ${row.id}::uuid)
          OR EXISTS (SELECT 1 FROM orders WHERE coupon_id = ${row.id}::uuid) AS used`;
    return r?.used ?? false;
  }

  private async write<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.prisma.$transaction(work, { maxWait: 10_000, timeout: 20_000 });
    } catch (error) {
      if (isUniqueViolation(error)) throw codeTaken();
      throw error;
    }
  }

  private async toView(db: Tx | PrismaService, row: Coupon, now: Date): Promise<AdminCouponView> {
    return {
      id: row.id,
      code: row.code.toUpperCase(),
      description: row.description,
      type: row.type,
      value: row.value,
      minOrderAmount: row.minOrderAmount,
      maxDiscount: row.maxDiscount,
      startsAt: iso(row.startsAt),
      endsAt: row.endsAt ? iso(row.endsAt) : null,
      usageLimit: row.usageLimit,
      usedCount: row.usedCount,
      perCustomerLimit: row.perCustomerLimit,
      firstOrderOnly: row.firstOrderOnly,
      isActive: row.isActive,
      state: stateOf(row, now),
      locked: await this.used(db, row),
      version: row.version,
      createdAt: iso(row.createdAt),
      updatedAt: iso(row.updatedAt),
    };
  }
}

function stripUndefined<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;
}

function snapshot(row: Coupon) {
  return {
    code: row.code,
    type: row.type,
    value: row.value,
    minOrderAmount: row.minOrderAmount,
    maxDiscount: row.maxDiscount,
    startsAt: iso(row.startsAt),
    endsAt: row.endsAt ? iso(row.endsAt) : null,
    usageLimit: row.usageLimit,
    perCustomerLimit: row.perCustomerLimit,
    firstOrderOnly: row.firstOrderOnly,
    isActive: row.isActive,
  };
}
