import { Injectable, Logger } from '@nestjs/common';
import { z } from 'zod';

import { iso } from '../../../contract/mappers.js';
import type { Paginated } from '../../../contract/types/index.js';
import { normalizeBdPhone } from '../../../contract/validation.js';
import { AppException } from '../../../core/errors/app-exception.js';
import { ErrorCode } from '../../../core/errors/error-codes.js';
import { type PageRequest, paginated } from '../../../core/http/pagination.js';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import { type Clock, InjectClock } from '../../../core/time/clock.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import type { AdminPrincipal } from '../../admin/admin-session.service.js';
import { type AuditActor, AuditService } from '../../audit-log/audit.service.js';
import { AdminOrdersService, maskPhone } from '../../orders/admin/admin-orders.service.js';
import { SessionService } from '../../session/session.service.js';

export const blockSchema = z.strictObject({ reason: z.string().trim().min(3).max(500) });

export interface CustomerListFilters {
  q?: string;
  status?: 'active' | 'blocked';
  from?: string;
  to?: string;
}

export interface AdminCustomerListItem {
  id: string;
  name: string;
  phone: string;
  email: string | null;
  status: string;
  orderCount: number;
  createdAt: string;
  lastLoginAt: string | null;
}

/** a•••@example.com (lists). */
export function maskEmail(email: string | null): string | null {
  if (!email) return null;
  const at = email.indexOf('@');
  return at > 0 ? `${email[0]}•••${email.slice(at)}` : '•••';
}

const DHAKA_OFFSET = '+06:00';
const notFound = () => new AppException(404, ErrorCode.CUSTOMER_NOT_FOUND, 'Customer not found.');

/**
 * Staff view of customer accounts (B5b-1b). Lists mask phone and email; the detail shows them
 * (customers.read). Block (customers.update): users.status = blocked and every session ends —
 * the session cache is fenced BEFORE the transaction commits, so no request after the commit
 * is served from a cached "active" snapshot. Orders already placed stay as they are. Login,
 * OTP login and register are refused for a blocked account (ACCOUNT_DISABLED / PHONE_TAKEN).
 */
@Injectable()
export class AdminCustomersService {
  private readonly logger = new Logger(AdminCustomersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly sessions: SessionService,
    private readonly adminOrders: AdminOrdersService,
    private readonly audit: AuditService,
    @InjectClock() private readonly clock: Clock,
  ) {}

  async list(
    filters: CustomerListFilters,
    page: PageRequest,
  ): Promise<Paginated<AdminCustomerListItem>> {
    const and: Prisma.UserWhereInput[] = [];
    if (filters.q) {
      const q = filters.q.trim();
      const phone = normalizeBdPhone(q);
      const or: Prisma.UserWhereInput[] = [
        { name: { contains: q, mode: 'insensitive' } },
        { email: { contains: q, mode: 'insensitive' } },
      ];
      if (/^\d{3,11}$/.test(phone)) or.push({ phone: { contains: phone } });
      and.push({ OR: or });
    }
    if (filters.status) and.push({ status: filters.status });
    if (filters.from)
      and.push({ createdAt: { gte: new Date(`${filters.from}T00:00:00${DHAKA_OFFSET}`) } });
    if (filters.to) {
      const end = new Date(`${filters.to}T00:00:00${DHAKA_OFFSET}`);
      end.setUTCDate(end.getUTCDate() + 1);
      and.push({ createdAt: { lt: end } });
    }
    const where: Prisma.UserWhereInput = and.length ? { AND: and } : {};
    const [rows, total] = await Promise.all([
      this.prisma.user.findMany({
        where,
        select: {
          id: true,
          name: true,
          phone: true,
          email: true,
          status: true,
          createdAt: true,
          lastLoginAt: true,
          _count: { select: { orders: true } },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: page.offset,
        take: page.pageSize,
      }),
      this.prisma.user.count({ where }),
    ]);
    return paginated(
      rows.map((u) => ({
        id: u.id,
        name: u.name,
        phone: maskPhone(u.phone),
        email: maskEmail(u.email),
        status: u.status,
        orderCount: u._count.orders,
        createdAt: iso(u.createdAt),
        lastLoginAt: u.lastLoginAt ? iso(u.lastLoginAt) : null,
      })),
      total,
      page,
    );
  }

  async get(id: string) {
    const user = await this.prisma.user.findUnique({
      where: { id },
      include: {
        addresses: {
          orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }],
          include: {
            division: { select: { name: true } },
            district: { select: { name: true } },
            area: { select: { name: true } },
          },
        },
      },
    });
    if (!user) throw notFound();
    const [stats] = await this.prisma.$queryRaw<
      Array<{
        order_count: number;
        delivered: number;
        cancelled: number;
        returned: number;
        failed_deliveries: number;
        pending: number;
        spent: number;
        last_order_at: Date | null;
      }>
    >`
      SELECT count(*)::int AS order_count,
        count(*) FILTER (WHERE status = 'delivered')::int AS delivered,
        count(*) FILTER (WHERE status = 'cancelled')::int AS cancelled,
        count(*) FILTER (WHERE status = 'returned' AND return_reason = 'customer_return')::int
          AS returned,
        count(*) FILTER (WHERE status = 'returned' AND return_reason = 'delivery_failed')::int
          AS failed_deliveries,
        count(*) FILTER (WHERE status = 'pending')::int AS pending,
        coalesce(sum(total) FILTER (WHERE status = 'delivered'), 0)::int AS spent,
        max(created_at) AS last_order_at
      FROM orders WHERE user_id = ${id}::uuid`;
    const [blocked] = await this.prisma.$queryRaw<Array<{ cod_blocked: boolean }>>`
      SELECT EXISTS (SELECT 1 FROM blocked_phones WHERE phone = ${user.phone}) AS cod_blocked`;
    const recent = await this.prisma.order.findMany({
      where: { userId: id },
      select: {
        id: true,
        orderNumber: true,
        status: true,
        paymentMethod: true,
        paymentStatus: true,
        total: true,
        createdAt: true,
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 5,
    });
    return {
      id: user.id,
      name: user.name,
      phone: user.phone,
      email: user.email,
      status: user.status,
      phoneVerified: user.phoneVerifiedAt !== null,
      hasPassword: user.passwordHash !== null,
      codBlocked: blocked?.cod_blocked ?? false,
      createdAt: iso(user.createdAt),
      lastLoginAt: user.lastLoginAt ? iso(user.lastLoginAt) : null,
      addresses: user.addresses.map((a) => ({
        id: a.id,
        label: a.label,
        fullName: a.fullName,
        phone: a.phone,
        divisionName: a.division.name,
        districtName: a.district.name,
        areaName: a.area.name,
        addressLine: a.addressLine,
        landmark: a.landmark,
        isDefault: a.isDefault,
      })),
      stats: {
        orderCount: stats?.order_count ?? 0,
        delivered: stats?.delivered ?? 0,
        cancelled: stats?.cancelled ?? 0,
        returned: stats?.returned ?? 0,
        failedDeliveries: stats?.failed_deliveries ?? 0,
        pending: stats?.pending ?? 0,
        totalSpent: stats?.spent ?? 0,
        lastOrderAt: stats?.last_order_at ? iso(stats.last_order_at) : null,
      },
      recentOrders: recent.map((o) => ({ ...o, createdAt: iso(o.createdAt) })),
    };
  }

  /** The account's orders (also needs orders.read). */
  async orders(admin: AdminPrincipal, id: string, page: PageRequest) {
    if (!admin.permissions.has('orders.read')) {
      throw new AppException(403, ErrorCode.FORBIDDEN, 'You are not allowed to view orders.');
    }
    const exists = await this.prisma.user.findUnique({ where: { id }, select: { id: true } });
    if (!exists) throw notFound();
    return this.adminOrders.list({ userId: id }, page);
  }

  async block(actor: AuditActor, id: string, input: z.output<typeof blockSchema>) {
    const head = await this.prisma.user.findUnique({ where: { id }, select: { id: true } });
    if (!head) throw notFound();
    // 1. Fence first: from now on no cached snapshot of this user is served or written.
    await this.sessions.fenceUser(id);
    // 2. Status + every session, one transaction (the DB path checks both).
    const { hashes, before } = await this.prisma.$transaction(async (tx) => {
      const [row] = await tx.$queryRaw<Array<{ status: string }>>`
        SELECT status::text AS status FROM users WHERE id = ${id}::uuid FOR UPDATE`;
      if (!row) throw notFound();
      await tx.user.update({
        where: { id },
        data: { status: 'blocked', updatedAt: this.clock.now() },
      });
      const revoked = await this.sessions.revokeAllInTx(tx, id);
      await this.audit.record(tx, actor, {
        action: 'customer.blocked',
        entityType: 'user',
        entityId: id,
        before: { status: row.status },
        after: { status: 'blocked', reason: input.reason, sessionsEnded: revoked.length },
      });
      return { hashes: revoked, before: row.status };
    });
    // 3. After the commit: drop the cache entries (they are fenced anyway).
    await this.sessions.dropCached(hashes);
    this.logger.log(`Customer ${id} blocked (was ${before}); ${hashes.length} session(s) ended`);
    return this.get(id);
  }

  /** Sessions stay ended; the customer logs in again. */
  async unblock(actor: AuditActor, id: string, input: z.output<typeof blockSchema>) {
    await this.prisma.$transaction(async (tx) => {
      const [row] = await tx.$queryRaw<Array<{ status: string }>>`
        SELECT status::text AS status FROM users WHERE id = ${id}::uuid FOR UPDATE`;
      if (!row) throw notFound();
      await tx.user.update({
        where: { id },
        data: { status: 'active', updatedAt: this.clock.now() },
      });
      await this.audit.record(tx, actor, {
        action: 'customer.unblocked',
        entityType: 'user',
        entityId: id,
        before: { status: row.status },
        after: { status: 'active', reason: input.reason },
      });
    });
    return this.get(id);
  }
}
