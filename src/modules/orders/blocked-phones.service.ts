import { Injectable } from '@nestjs/common';
import { z } from 'zod';

import { bdPhoneSchema } from '../../contract/validation.js';
import { AppException } from '../../core/errors/app-exception.js';
import { ErrorCode } from '../../core/errors/error-codes.js';
import type { Paginated } from '../../contract/types/index.js';
import { type PageRequest, paginated } from '../../core/http/pagination.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { type Clock, InjectClock } from '../../core/time/clock.js';
import type { Prisma } from '../../generated/prisma/client.js';
import type { AdminPrincipal } from '../admin/admin-session.service.js';
import { type AuditActor, AuditService } from '../audit-log/audit.service.js';
import { maskPhone } from './admin/admin-orders.service.js';

type Db = Pick<Prisma.TransactionClient, '$queryRaw'>;

export const blockPhoneSchema = z.strictObject({
  phone: bdPhoneSchema,
  reason: z.string().trim().min(3).max(500),
});

/** Neutral on purpose: never says "blocked"; online payment stays open. */
export const codNotAvailable = () =>
  new AppException(
    403,
    ErrorCode.COD_NOT_AVAILABLE,
    "Cash on delivery isn't available for this order. Please pay online with bKash, Nagad or card.",
  );

export interface BlockedPhoneView {
  phone: string;
  reason: string;
  blockedBy: { id: string; name: string } | null;
  createdAt: string;
}

/**
 * Phones that may not order cash on delivery (fake COD orders). Stored normalized (01XXXXXXXXX,
 * CHECK), so +880 / 880 / 01 forms all match. Checked inside the order transaction for the
 * order phone and the account's phone, guest or logged in. Deleting a row takes effect for the
 * next order at once.
 */
@Injectable()
export class BlockedPhonesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @InjectClock() private readonly clock: Clock,
  ) {}

  /** Throws 403 COD_NOT_AVAILABLE when any of the (normalized) phones is blocked for COD. */
  async assertCodAllowed(db: Db, phones: Array<string | null | undefined>): Promise<void> {
    const list = [...new Set(phones.filter((p): p is string => !!p))];
    if (!list.length) return;
    const [row] = await db.$queryRaw<Array<{ blocked: boolean }>>`
      SELECT EXISTS (SELECT 1 FROM blocked_phones WHERE phone = ANY(${list}::text[])) AS blocked`;
    if (row?.blocked) throw codNotAvailable();
  }

  /** Staff list: full numbers (customers.update only). */
  async list(q: string | undefined, page: PageRequest): Promise<Paginated<BlockedPhoneView>> {
    const where: Prisma.BlockedPhoneWhereInput = q ? { phone: { contains: q } } : {};
    const [rows, total] = await Promise.all([
      this.prisma.blockedPhone.findMany({
        where,
        include: { blockedBy: { select: { id: true, name: true } } },
        orderBy: [{ createdAt: 'desc' }, { phone: 'asc' }],
        skip: page.offset,
        take: page.pageSize,
      }),
      this.prisma.blockedPhone.count({ where }),
    ]);
    return paginated(
      rows.map((r) => ({
        phone: r.phone,
        reason: r.reason,
        blockedBy: r.blockedBy,
        createdAt: r.createdAt.toISOString(),
      })),
      total,
      page,
    );
  }

  /** Idempotent: blocking a blocked phone keeps the first row (and its reason). */
  async block(
    admin: AdminPrincipal,
    actor: AuditActor,
    input: z.output<typeof blockPhoneSchema>,
  ): Promise<{ phone: string; created: boolean }> {
    return this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<Array<{ phone: string }>>`
        INSERT INTO blocked_phones (phone, reason, blocked_by, created_at)
        VALUES (${input.phone}, ${input.reason}, ${admin.adminId}::uuid, ${this.clock.now()})
        ON CONFLICT (phone) DO NOTHING RETURNING phone`;
      if (rows.length) {
        await this.audit.record(tx, actor, {
          action: 'blocked_phone.create',
          entityType: 'blocked_phone',
          entityId: null,
          // The audit row keeps only the masked number (raw phones stay out of logs).
          after: { phone: maskPhone(input.phone), reason: input.reason },
        });
      }
      return { phone: input.phone, created: rows.length > 0 };
    });
  }

  async unblock(actor: AuditActor, phone: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<Array<{ reason: string }>>`
        DELETE FROM blocked_phones WHERE phone = ${phone} RETURNING reason`;
      if (!rows.length) {
        throw new AppException(404, ErrorCode.NOT_FOUND, 'This phone is not blocked.');
      }
      await this.audit.record(tx, actor, {
        action: 'blocked_phone.delete',
        entityType: 'blocked_phone',
        entityId: null,
        before: { phone: maskPhone(phone), reason: rows[0]!.reason },
      });
    });
  }
}
