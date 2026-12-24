import { Injectable } from '@nestjs/common';

import type { Paginated } from '../../contract/types/index.js';
import { type PageRequest, paginated } from '../../core/http/pagination.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import type { Prisma } from '../../generated/prisma/client.js';

/** Who did it, from where. adminUserId null + actorType system = CLI / background job. */
export interface AuditActor {
  adminUserId: string | null;
  actorType: 'admin' | 'system';
  ip: string | null;
  userAgent: string | null;
  requestId: string | null;
}

export interface AuditEntry {
  /** e.g. "admin.login_failed", "admin_user.disabled". */
  action: string;
  entityType: string;
  entityId?: string | null;
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
}

export interface AuditLogView {
  id: string;
  admin: { id: string; name: string; email: string } | null;
  actorType: string;
  action: string;
  entityType: string;
  entityId: string | null;
  before: unknown;
  after: unknown;
  ip: string | null;
  userAgent: string | null;
  requestId: string | null;
  createdAt: string;
}

export interface AuditFilters {
  adminUserId?: string;
  action?: string;
  entityType?: string;
  entityId?: string;
  from?: Date;
  to?: Date;
}

/**
 * Keys that never enter the audit log, at any depth. Callers already pass allow-listed views
 * (e.g. toAuditAdmin); this is the second line of defence.
 */
const FORBIDDEN_KEYS = new Set(
  [
    'password',
    'passwordHash',
    'newPassword',
    'currentPassword',
    'temporaryPassword',
    'token',
    'tokenHash',
    'secret',
    'totpSecret',
    'totpSecretEnc',
    'totpPendingSecretEnc',
    'code',
    'codeHash',
    'recoveryCode',
    'recoveryCodes',
    'otpauthUri',
  ].map((key) => key.toLowerCase()),
);

export function scrubAudit(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrubAudit);
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'bigint') return value.toString();
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([key]) => !FORBIDDEN_KEYS.has(key.toLowerCase()))
        .map(([key, inner]) => [key, scrubAudit(inner)]),
    );
  }
  return value;
}

/** Only the fields that changed (both sides), so a row shows exactly what an action did. */
export function auditDiff(
  before: Record<string, unknown> | null | undefined,
  after: Record<string, unknown> | null | undefined,
): { before: Record<string, unknown> | null; after: Record<string, unknown> | null } {
  const b = before ? (scrubAudit(before) as Record<string, unknown>) : null;
  const a = after ? (scrubAudit(after) as Record<string, unknown>) : null;
  if (!b || !a) return { before: b, after: a };
  const changed = [...new Set([...Object.keys(b), ...Object.keys(a)])].filter(
    (key) => JSON.stringify(b[key]) !== JSON.stringify(a[key]),
  );
  return {
    before: Object.fromEntries(changed.map((key) => [key, b[key] ?? null])),
    after: Object.fromEntries(changed.map((key) => [key, a[key] ?? null])),
  };
}

const json = (value: Record<string, unknown> | null) =>
  (value ?? undefined) as Prisma.InputJsonValue | undefined;

/**
 * The admin audit log (append-only: a trigger rejects UPDATE/DELETE). record() takes the SAME
 * transaction client as the change it describes, so both commit or neither does.
 */
@Injectable()
export class AuditService {
  constructor(private readonly prisma: PrismaService) {}

  async record(
    db: Prisma.TransactionClient | PrismaService,
    actor: AuditActor,
    entry: AuditEntry,
  ): Promise<void> {
    const { before, after } = auditDiff(entry.before, entry.after);
    await db.auditLog.create({
      data: {
        adminUserId: actor.adminUserId,
        actorType: actor.actorType,
        action: entry.action,
        entityType: entry.entityType,
        entityId: entry.entityId ?? null,
        before: json(before),
        after: json(after),
        ip: actor.ip,
        userAgent: actor.userAgent,
        requestId: actor.requestId,
      },
    });
  }

  async list(filters: AuditFilters, page: PageRequest): Promise<Paginated<AuditLogView>> {
    const where: Prisma.AuditLogWhereInput = {
      ...(filters.adminUserId ? { adminUserId: filters.adminUserId } : {}),
      ...(filters.action ? { action: filters.action } : {}),
      ...(filters.entityType ? { entityType: filters.entityType } : {}),
      ...(filters.entityId ? { entityId: filters.entityId } : {}),
      ...(filters.from || filters.to
        ? {
            createdAt: {
              ...(filters.from ? { gte: filters.from } : {}),
              ...(filters.to ? { lt: filters.to } : {}),
            },
          }
        : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.auditLog.findMany({
        where,
        include: { adminUser: { select: { id: true, name: true, email: true } } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: page.offset,
        take: page.pageSize,
      }),
      this.prisma.auditLog.count({ where }),
    ]);
    return paginated(
      rows.map((row) => ({
        id: row.id,
        admin: row.adminUser,
        actorType: row.actorType,
        action: row.action,
        entityType: row.entityType,
        entityId: row.entityId,
        before: row.before,
        after: row.after,
        ip: row.ip,
        userAgent: row.userAgent,
        requestId: row.requestId,
        createdAt: row.createdAt.toISOString(),
      })),
      total,
      page,
    );
  }
}
