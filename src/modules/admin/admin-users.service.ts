import { Injectable } from '@nestjs/common';
import type { Request } from 'express';

import type { Paginated } from '../../contract/types/index.js';
import { AppException } from '../../core/errors/app-exception.js';
import { ErrorCode } from '../../core/errors/error-codes.js';
import { type PageRequest, paginated } from '../../core/http/pagination.js';
import { lockKey } from '../../core/prisma/locks.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { type Clock, InjectClock } from '../../core/time/clock.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { type AuditActor, AuditService } from '../audit-log/audit.service.js';
import { hashPassword } from '../customers/passwords.js';
import { AdminAuthService } from './admin-auth.service.js';
import { type AdminPrincipal, AdminSessionService } from './admin-session.service.js';
import { temporaryPassword } from './password-policy.js';
import { type AdminRoleCode, ROLES } from './permissions.js';

export interface AdminUserView {
  id: string;
  email: string;
  name: string;
  role: AdminRoleCode;
  isActive: boolean;
  twoFactorEnabled: boolean;
  mustChangePassword: boolean;
  lockedUntil: string | null;
  lastLoginAt: string | null;
  createdAt: string;
}

const adminInclude = { role: { select: { code: true } } } as const;
type AdminRow = Prisma.AdminUserGetPayload<{ include: typeof adminInclude }>;

export function toAdminUserView(row: AdminRow): AdminUserView {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role.code,
    isActive: row.isActive,
    twoFactorEnabled: row.totpEnabledAt !== null,
    mustChangePassword: row.mustChangePassword,
    lockedUntil: row.lockedUntil?.toISOString() ?? null,
    lastLoginAt: row.lastLoginAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

/** The audit view of an admin user: an allow-list (never hashes, secrets or tokens). */
function toAuditAdmin(row: AdminRow) {
  const view = toAdminUserView(row);
  return {
    email: view.email,
    name: view.name,
    role: view.role,
    isActive: view.isActive,
    twoFactorEnabled: view.twoFactorEnabled,
    mustChangePassword: view.mustChangePassword,
    lockedUntil: view.lockedUntil,
  };
}

/** Serializes every change that could leave the shop without an active admin. */
const LAST_ADMIN_LOCK = 'admin-users:last-admin';

const notFound = () => new AppException(404, ErrorCode.NOT_FOUND, 'Admin user not found.');
const forbiddenSelf = (message: string) => new AppException(403, ErrorCode.FORBIDDEN, message);
const lastAdmin = () =>
  new AppException(
    409,
    ErrorCode.LAST_ADMIN,
    'At least one active admin with the Admin role must remain.',
  );

/**
 * Admin user management (admin_users.manage + re-auth). Every change runs in one transaction
 * with its audit row; the acting admin is re-checked inside it (still active, still allowed),
 * so a request admitted just before the actor lost the right cannot slip through. Disabling or
 * demoting takes the last-admin lock first, then counts: two admins demoting each other at the
 * same moment cannot both succeed.
 */
@Injectable()
export class AdminUsersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sessions: AdminSessionService,
    private readonly auth: AdminAuthService,
    private readonly audit: AuditService,
    @InjectClock() private readonly clock: Clock,
  ) {}

  async list(query: { q?: string }, page: PageRequest): Promise<Paginated<AdminUserView>> {
    const where: Prisma.AdminUserWhereInput = query.q
      ? {
          OR: [
            { email: { contains: query.q, mode: 'insensitive' } },
            { name: { contains: query.q, mode: 'insensitive' } },
          ],
        }
      : {};
    const [rows, total] = await Promise.all([
      this.prisma.adminUser.findMany({
        where,
        include: adminInclude,
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        skip: page.offset,
        take: page.pageSize,
      }),
      this.prisma.adminUser.count({ where }),
    ]);
    return paginated(rows.map(toAdminUserView), total, page);
  }

  async get(id: string): Promise<AdminUserView> {
    const row = await this.prisma.adminUser.findUnique({ where: { id }, include: adminInclude });
    if (!row) throw notFound();
    return toAdminUserView(row);
  }

  /** A new admin with a temporary password (shown once) that must be changed at first login. */
  async create(
    actorAdmin: AdminPrincipal,
    input: { email: string; name: string; role: AdminRoleCode },
    request: Request,
  ): Promise<{ admin: AdminUserView; temporaryPassword: string }> {
    const password = temporaryPassword();
    const passwordHash = await hashPassword(password);
    const actor = this.sessions.actor(request, actorAdmin.adminId);
    const admin = await this.prisma.$transaction(async (tx) => {
      await this.assertActor(tx, actorAdmin);
      if (await tx.adminUser.findUnique({ where: { email: input.email }, select: { id: true } })) {
        throw new AppException(409, ErrorCode.EMAIL_TAKEN, 'An admin with this email exists.');
      }
      const role = await tx.role.findUniqueOrThrow({ where: { code: input.role } });
      const row = await tx.adminUser.create({
        data: {
          email: input.email,
          name: input.name,
          roleId: role.id,
          passwordHash,
          mustChangePassword: true,
          passwordChangedAt: this.clock.now(),
        },
        include: adminInclude,
      });
      await this.audit.record(tx, actor, {
        action: 'admin_user.created',
        entityType: 'admin_user',
        entityId: row.id,
        after: toAuditAdmin(row),
      });
      return row;
    });
    return { admin: toAdminUserView(admin), temporaryPassword: password };
  }

  async update(
    actorAdmin: AdminPrincipal,
    id: string,
    input: { name?: string; role?: AdminRoleCode },
    request: Request,
  ): Promise<AdminUserView> {
    if (input.role !== undefined && id === actorAdmin.adminId) {
      throw forbiddenSelf('You cannot change your own role.');
    }
    return this.change(actorAdmin, id, request, 'admin_user.updated', async (tx, before) => {
      const data: Prisma.AdminUserUpdateInput = {};
      if (input.name !== undefined) data.name = input.name;
      if (input.role !== undefined && input.role !== before.role.code) {
        if (before.role.code === 'admin') await this.assertNotLastAdmin(tx, id);
        data.role = { connect: { code: input.role } };
      }
      const after = await tx.adminUser.update({ where: { id }, data, include: adminInclude });
      // A new role takes effect at once (the guard reads the role on every request).
      return after;
    });
  }

  async disable(actorAdmin: AdminPrincipal, id: string, request: Request) {
    if (id === actorAdmin.adminId) throw forbiddenSelf('You cannot disable your own account.');
    return this.change(actorAdmin, id, request, 'admin_user.disabled', async (tx, before) => {
      if (before.role.code === 'admin' && before.isActive) await this.assertNotLastAdmin(tx, id);
      const after = await tx.adminUser.update({
        where: { id },
        data: { isActive: false },
        include: adminInclude,
      });
      await this.sessions.revokeAll(tx, id);
      return after;
    });
  }

  enable(actorAdmin: AdminPrincipal, id: string, request: Request) {
    return this.change(actorAdmin, id, request, 'admin_user.enabled', (tx) =>
      tx.adminUser.update({ where: { id }, data: { isActive: true }, include: adminInclude }),
    );
  }

  unlock(actorAdmin: AdminPrincipal, id: string, request: Request) {
    return this.change(actorAdmin, id, request, 'admin_user.unlocked', (tx) =>
      tx.adminUser.update({
        where: { id },
        data: { failedLoginCount: 0, lockedUntil: null },
        include: adminInclude,
      }),
    );
  }

  /** Another admin lost their authenticator: they enroll again at their next login. */
  async resetTwoFactor(actorAdmin: AdminPrincipal, id: string, request: Request) {
    if (id === actorAdmin.adminId) {
      throw forbiddenSelf('Reset your own two-factor authentication from your account page.');
    }
    return this.change(actorAdmin, id, request, 'admin_user.totp_reset', async (tx) => {
      await this.auth.clearTotp(tx, id);
      return tx.adminUser.findUniqueOrThrow({ where: { id }, include: adminInclude });
    });
  }

  async resetPassword(
    actorAdmin: AdminPrincipal,
    id: string,
    request: Request,
  ): Promise<{ admin: AdminUserView; temporaryPassword: string }> {
    if (id === actorAdmin.adminId) {
      throw forbiddenSelf('Change your own password from your account page.');
    }
    const password = temporaryPassword();
    const passwordHash = await hashPassword(password);
    const admin = await this.change(
      actorAdmin,
      id,
      request,
      'admin_user.password_reset',
      async (tx) => {
        const after = await tx.adminUser.update({
          where: { id },
          data: {
            passwordHash,
            mustChangePassword: true,
            passwordChangedAt: this.clock.now(),
          },
          include: adminInclude,
        });
        await this.sessions.revokeAll(tx, id);
        return after;
      },
    );
    return { admin, temporaryPassword: password };
  }

  private async change(
    actorAdmin: AdminPrincipal,
    id: string,
    request: Request,
    action: string,
    work: (tx: Prisma.TransactionClient, before: AdminRow) => Promise<AdminRow>,
  ): Promise<AdminUserView> {
    const actor: AuditActor = this.sessions.actor(request, actorAdmin.adminId);
    const after = await this.prisma.$transaction(async (tx) => {
      await lockKey(tx, LAST_ADMIN_LOCK);
      await this.assertActor(tx, actorAdmin);
      const before = await tx.adminUser.findUnique({ where: { id }, include: adminInclude });
      if (!before) throw notFound();
      const changed = await work(tx, before);
      await this.audit.record(tx, actor, {
        action,
        entityType: 'admin_user',
        entityId: id,
        before: toAuditAdmin(before),
        after: toAuditAdmin(changed),
      });
      return changed;
    });
    return toAdminUserView(after);
  }

  /** The actor, under the lock: still active and still allowed to manage admins. */
  private async assertActor(tx: Prisma.TransactionClient, actorAdmin: AdminPrincipal) {
    const actor = await tx.adminUser.findUnique({
      where: { id: actorAdmin.adminId },
      include: adminInclude,
    });
    if (
      !actor?.isActive ||
      !(ROLES[actor.role.code].permissions as readonly string[]).includes('admin_users.manage')
    ) {
      throw new AppException(403, ErrorCode.FORBIDDEN, 'You do not have access to this.');
    }
  }

  private async assertNotLastAdmin(tx: Prisma.TransactionClient, exceptId: string) {
    const others = await tx.adminUser.count({
      where: { id: { not: exceptId }, isActive: true, role: { code: 'admin' } },
    });
    if (others === 0) throw lastAdmin();
  }
}
