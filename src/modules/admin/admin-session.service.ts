import { Injectable } from '@nestjs/common';
import type { Request, Response } from 'express';

import { InjectEnv } from '../../core/config/config.module.js';
import type { Env } from '../../core/config/env.js';
import { clientIp } from '../../core/http/client-ip.js';
import { COOKIE } from '../../core/http/cookies.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { pepperedHash, randomToken, sha256Hex } from '../../core/security/hashing.js';
import { type Clock, InjectClock } from '../../core/time/clock.js';
import type { Prisma } from '../../generated/prisma/client.js';
import type { AuditActor } from '../audit-log/audit.service.js';
import { type AdminRoleCode, type PermissionCode, ROLES } from './permissions.js';

const MINUTE = 60_000;

export const ADMIN_SESSION_RULES = {
  /** A full session unused this long is dead. */
  idleMs: 30 * MINUTE,
  /** Full session lifetime from 2FA, however active. */
  absoluteMs: 12 * 60 * MINUTE,
  /** Password checked, 2FA not done yet. */
  preAuthMs: 10 * MINUTE,
  /** Sensitive actions need password + TOTP re-checked this recently. */
  reauthMs: 5 * MINUTE,
  /** last_activity_at is written at most this often. */
  touchEveryMs: MINUTE,
} as const;

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export type AdminStage = 'enroll' | 'totp' | 'active';

/** The admin behind a request, read from Postgres on EVERY request (no cache). */
export interface AdminPrincipal {
  sessionId: string;
  adminId: string;
  email: string;
  name: string;
  role: AdminRoleCode;
  permissions: ReadonlySet<PermissionCode>;
  stage: AdminStage;
  mustChangePassword: boolean;
  expiresAt: Date;
  idleExpiresAt: Date;
  reauthAt: Date | null;
}

type Db = Prisma.TransactionClient | PrismaService;

/**
 * Admin sessions — fully separate from customers: own cookie (`ps_admin_session`, SameSite
 * Strict), own table, own guard; no Redis cache, so revoking a session or disabling an admin
 * takes effect on the very next request. Tokens are random (256 bit), stored as sha256.
 */
@Injectable()
export class AdminSessionService {
  constructor(
    private readonly prisma: PrismaService,
    @InjectEnv() private readonly env: Env,
    @InjectClock() private readonly clock: Clock,
  ) {}

  readToken(request: Request): string | undefined {
    const value = (request.cookies as Record<string, unknown> | undefined)?.[COOKIE.adminSession];
    return typeof value === 'string' && TOKEN_PATTERN.test(value) ? value : undefined;
  }

  hasCookie(request: Request): boolean {
    return (
      (request.cookies as Record<string, unknown> | undefined)?.[COOKIE.adminSession] !== undefined
    );
  }

  /** A NEW session (new token every time: password step, 2FA step, password change). */
  async create(
    db: Db,
    adminId: string,
    request: Request,
    stage: 'pre-auth' | 'full',
  ): Promise<{ token: string; sessionId: string; expiresAt: Date }> {
    const token = randomToken(32);
    const now = this.clock.now();
    const expiresAt = new Date(
      now.getTime() +
        (stage === 'full' ? ADMIN_SESSION_RULES.absoluteMs : ADMIN_SESSION_RULES.preAuthMs),
    );
    const ip = clientIp(request, this.env.TRUST_CLOUDFLARE);
    const row = await db.adminSession.create({
      data: {
        adminUserId: adminId,
        tokenHash: sha256Hex(token),
        expiresAt,
        createdAt: now,
        lastActivityAt: now,
        // 2FA just passed: counts as a fresh re-auth (e.g. the forced password change).
        mfaVerifiedAt: stage === 'full' ? now : null,
        reauthAt: stage === 'full' ? now : null,
        ipHash: pepperedHash(this.env.HASH_PEPPER, ip),
        ip: validIp(ip),
        userAgent: request.headers['user-agent']?.slice(0, 255) ?? null,
      },
      select: { id: true },
    });
    return { token, sessionId: row.id, expiresAt };
  }

  /** The live session for a token, or null (expired, idle, revoked, admin disabled). */
  async lookup(token: string): Promise<AdminPrincipal | null> {
    const row = await this.prisma.adminSession.findUnique({
      where: { tokenHash: sha256Hex(token) },
      include: { adminUser: { include: { role: { select: { code: true } } } } },
    });
    const now = this.clock.now().getTime();
    if (!row || row.revokedAt || row.expiresAt.getTime() <= now) return null;
    const admin = row.adminUser;
    if (!admin.isActive) return null;
    const full = row.mfaVerifiedAt !== null;
    const idleExpires = full
      ? row.lastActivityAt.getTime() + ADMIN_SESSION_RULES.idleMs
      : row.expiresAt.getTime();
    if (idleExpires <= now) return null;

    let lastActivity = row.lastActivityAt.getTime();
    if (full && now - lastActivity >= ADMIN_SESSION_RULES.touchEveryMs) {
      // Throttled write; the condition makes concurrent requests write once.
      await this.prisma.adminSession.updateMany({
        where: {
          id: row.id,
          lastActivityAt: { lt: new Date(now - ADMIN_SESSION_RULES.touchEveryMs + 1) },
        },
        data: { lastActivityAt: new Date(now) },
      });
      lastActivity = now;
    }

    const role = admin.role.code;
    return {
      sessionId: row.id,
      adminId: admin.id,
      email: admin.email,
      name: admin.name,
      role,
      permissions: new Set(ROLES[role].permissions),
      stage: full ? 'active' : admin.totpEnabledAt ? 'totp' : 'enroll',
      mustChangePassword: admin.mustChangePassword,
      expiresAt: row.expiresAt,
      idleExpiresAt: new Date(
        full
          ? Math.min(lastActivity + ADMIN_SESSION_RULES.idleMs, row.expiresAt.getTime())
          : row.expiresAt.getTime(),
      ),
      reauthAt: row.reauthAt,
    };
  }

  async revoke(db: Db, sessionId: string): Promise<void> {
    await db.adminSession.updateMany({
      where: { id: sessionId, revokedAt: null },
      data: { revokedAt: this.clock.now() },
    });
  }

  /** Every session of the admin (optionally but one). */
  async revokeAll(db: Db, adminId: string, exceptSessionId?: string): Promise<number> {
    const result = await db.adminSession.updateMany({
      where: {
        adminUserId: adminId,
        revokedAt: null,
        ...(exceptSessionId ? { id: { not: exceptSessionId } } : {}),
      },
      data: { revokedAt: this.clock.now() },
    });
    return result.count;
  }

  /** Sessions still before 2FA (a lock ends them; full sessions are left alone). */
  async revokePreAuth(db: Db, adminId: string): Promise<number> {
    const result = await db.adminSession.updateMany({
      where: { adminUserId: adminId, revokedAt: null, mfaVerifiedAt: null },
      data: { revokedAt: this.clock.now() },
    });
    return result.count;
  }

  async markReauth(sessionId: string): Promise<void> {
    await this.prisma.adminSession.update({
      where: { id: sessionId },
      data: { reauthAt: this.clock.now() },
    });
  }

  reauthFresh(principal: AdminPrincipal): boolean {
    return (
      principal.reauthAt !== null &&
      this.clock.now().getTime() - principal.reauthAt.getTime() <= ADMIN_SESSION_RULES.reauthMs
    );
  }

  /** The admin's live sessions (newest first). */
  listLive(adminId: string) {
    const now = this.clock.now();
    return this.prisma.adminSession.findMany({
      where: {
        adminUserId: adminId,
        revokedAt: null,
        expiresAt: { gt: now },
        OR: [
          { mfaVerifiedAt: null },
          { lastActivityAt: { gt: new Date(now.getTime() - ADMIN_SESSION_RULES.idleMs) } },
        ],
      },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        createdAt: true,
        lastActivityAt: true,
        mfaVerifiedAt: true,
        userAgent: true,
        ip: true,
      },
    });
  }

  setCookie(response: Response, token: string, expiresAt: Date): void {
    response.cookie(COOKIE.adminSession, token, {
      ...this.cookieOptions(),
      maxAge: Math.max(0, expiresAt.getTime() - this.clock.now().getTime()),
    });
  }

  clearCookie(response: Response): void {
    response.clearCookie(COOKIE.adminSession, this.cookieOptions());
  }

  /** Who is acting, for the audit log. */
  actor(request: Request, adminUserId: string | null): AuditActor {
    const id = (request as Request & { id?: unknown }).id;
    return {
      adminUserId,
      actorType: 'admin',
      ip: validIp(clientIp(request, this.env.TRUST_CLOUDFLARE)),
      userAgent: request.headers['user-agent']?.slice(0, 255) ?? null,
      requestId: typeof id === 'string' ? id : null,
    };
  }

  private cookieOptions() {
    // Strict: an admin action is never the target of a cross-site navigation.
    return {
      path: '/',
      sameSite: 'strict' as const,
      secure: this.env.COOKIE_SECURE,
      httpOnly: true,
    };
  }
}

/** Express may report IPv4-mapped IPv6 ("::ffff:1.2.3.4"); inet accepts it. Unknown → null. */
function validIp(ip: string): string | null {
  return /^[0-9a-fA-F:.]+$/.test(ip) ? ip : null;
}
