import { Injectable, Module } from '@nestjs/common';

import { PrismaService } from '../../core/prisma/prisma.service.js';
import type { Coupon, Prisma } from '../../generated/prisma/client.js';
import type { CouponRecord } from '../pricing/pricing.js';

type Db = Prisma.TransactionClient;

function toRecord(row: Coupon): CouponRecord {
  return {
    id: row.id,
    code: row.code.toUpperCase(),
    description: row.description,
    type: row.type,
    value: row.value,
    minOrderAmount: row.minOrderAmount,
    maxDiscount: row.maxDiscount,
    startsAt: row.startsAt,
    endsAt: row.endsAt,
    usageLimit: row.usageLimit,
    usedCount: row.usedCount,
    perCustomerLimit: row.perCustomerLimit,
    firstOrderOnly: row.firstOrderOnly,
    isActive: row.isActive,
  };
}

/**
 * The coupons and coupon_redemptions tables. Order create/cancel call the tx methods inside
 * their own transaction (lock order: variants → coupons → products).
 */
@Injectable()
export class CouponsService {
  constructor(private readonly prisma: PrismaService) {}

  /** By code (case-insensitive, trimmed); deleted coupons do not exist. */
  async findByCode(code: string): Promise<CouponRecord | null> {
    const normalized = code.trim();
    if (!normalized || normalized.length > 64) return null;
    const row = await this.prisma.coupon.findFirst({
      where: { code: normalized, deletedAt: null },
    });
    return row ? toRecord(row) : null;
  }

  /** By id inside a transaction (order revive); deleted coupons do not exist. */
  async findById(db: Db, id: string): Promise<CouponRecord | null> {
    const row = await db.coupon.findFirst({ where: { id, deletedAt: null } });
    return row ? toRecord(row) : null;
  }

  /** Live redemptions (cancelled orders release theirs) by this phone OR this user. */
  async usedByCustomer(
    couponId: string,
    customer: { phone?: string | null; userId?: string | null },
    db: Db = this.prisma,
  ): Promise<number> {
    const or: Prisma.CouponRedemptionWhereInput[] = [];
    if (customer.phone) or.push({ phone: customer.phone });
    if (customer.userId) or.push({ userId: customer.userId });
    if (!or.length) return 0;
    return db.couponRedemption.count({ where: { couponId, OR: or } });
  }

  /**
   * Atomic usage claim: used_count + 1 only while the coupon is active, not deleted and under
   * its limit (concurrent orders cannot overshoot the limit). false = limit reached/disabled.
   */
  async claim(tx: Db, couponId: string): Promise<boolean> {
    const updated = await tx.$executeRaw`
      UPDATE coupons SET used_count = used_count + 1, updated_at = now()
      WHERE id = ${couponId}::uuid AND is_active AND deleted_at IS NULL
        AND (usage_limit IS NULL OR used_count < usage_limit)`;
    return updated === 1;
  }

  async recordRedemption(
    tx: Db,
    data: {
      couponId: string;
      orderId: string;
      userId: string | null;
      phone: string;
      discountAmount: number;
    },
  ): Promise<void> {
    await tx.couponRedemption.create({ data });
  }

  /** Cancel/expiry: delete the order's redemption and give the use back (same transaction). */
  async release(tx: Db, orderId: string): Promise<void> {
    const removed = await tx.$queryRaw<Array<{ coupon_id: string }>>`
      DELETE FROM coupon_redemptions WHERE order_id = ${orderId}::uuid RETURNING coupon_id`;
    for (const { coupon_id } of removed) {
      await tx.$executeRaw`
        UPDATE coupons SET used_count = used_count - 1, updated_at = now()
        WHERE id = ${coupon_id}::uuid AND used_count > 0`;
    }
  }
}

@Module({ providers: [CouponsService], exports: [CouponsService] })
export class CouponsModule {}
