import { Injectable, Logger } from '@nestjs/common';
import type { Request, Response } from 'express';

import { CaptchaService } from '../../core/captcha/captcha.service.js';
import { InjectEnv } from '../../core/config/config.module.js';
import type { Env } from '../../core/config/env.js';
import { AppException } from '../../core/errors/app-exception.js';
import { ErrorCode } from '../../core/errors/error-codes.js';
import { clientIp } from '../../core/http/client-ip.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { serviceUnavailable } from '../../core/rate-limit/rate-limit.guard.js';
import { RateLimitService } from '../../core/rate-limit/rate-limit.service.js';
import { pepperedHash } from '../../core/security/hashing.js';
import { type Clock, InjectClock } from '../../core/time/clock.js';
import type { AdminUser, Prisma } from '../../generated/prisma/client.js';
import { type AuditActor, AuditService } from '../audit-log/audit.service.js';
import { hashPassword, verifyPassword } from '../customers/passwords.js';
import {
  ADMIN_SESSION_RULES,
  type AdminPrincipal,
  AdminSessionService,
} from './admin-session.service.js';
import { adminPasswordProblem } from './password-policy.js';
import {
  hashRecoveryCode,
  newRecoveryCode,
  normalizeRecoveryCode,
  RECOVERY_CODE_COUNT,
} from './recovery-codes.js';
import {
  decryptTotpSecret,
  encryptTotpSecret,
  newTotpSecret,
  totpUri,
  verifyTotp,
} from './totp.js';

/** Failures (password, TOTP, recovery code, re-auth) before a lock; reset only by a 2FA pass. */
export const ADMIN_LOCKOUT = { failures: 5, lockMs: 15 * 60_000 } as const;

/** Per-email login attempts (fail closed: Redis down → 503). Per-IP limits are on the route. */
const EMAIL_LIMIT = { name: 'admin-login-email', limit: 20, windowSeconds: 15 * 60 } as const;

/** Every login failure looks the same: unknown email, wrong password, locked, disabled. */
export const loginFailed = () =>
  new AppException(
    401,
    ErrorCode.INVALID_CREDENTIALS,
    'Email or password is incorrect, or the account is temporarily locked. Try again later.',
  );

const wrongCode = () =>
  new AppException(400, ErrorCode.INVALID_TOTP_CODE, 'The code is incorrect or has expired.');
const wrongReauth = () =>
  new AppException(
    400,
    ErrorCode.INVALID_CREDENTIALS,
    'The password or code is incorrect, or the account is temporarily locked. Try again later.',
  );
const conflict = (message: string) => new AppException(409, ErrorCode.CONFLICT, message);

export interface AdminSessionView {
  admin: { id: string; email: string; name: string; role: string; permissions: string[] };
  stage: 'enroll' | 'totp' | 'active';
  mustChangePassword: boolean;
  expiresAt: string;
  idleExpiresAt: string;
  reauthUntil: string | null;
}

export interface SecondFactor {
  code?: string;
  recoveryCode?: string;
}

type FailureReason =
  | 'unknown_email'
  | 'disabled'
  | 'locked'
  | 'password'
  | 'totp'
  | 'totp_enroll'
  | 'recovery_code'
  | 'reauth';

/**
 * Admin login: email + password (captcha, CSRF) → pre-2FA session → TOTP enroll or verify
 * (or a recovery code) → full session. Every step that succeeds issues a NEW token.
 *
 * Lockout: failed_login_count on admin_users counts every wrong password, TOTP, recovery code and
 * re-auth (atomic, never lost under concurrency); only a 2FA pass resets it, so opening a new
 * login session does not reset the TOTP budget. The 5th failure locks the account for 15 minutes:
 * new logins and pre-2FA sessions end, FULL sessions stay (otherwise anyone knowing an admin's
 * email could log them out at will). Attempts during the lock change nothing (no extension);
 * after it the count starts again from 0. Re-auth failures that lock also end the session that
 * made them.
 */
@Injectable()
export class AdminAuthService {
  private readonly logger = new Logger(AdminAuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly sessions: AdminSessionService,
    private readonly audit: AuditService,
    private readonly captcha: CaptchaService,
    private readonly limits: RateLimitService,
    @InjectEnv() private readonly env: Env,
    @InjectClock() private readonly clock: Clock,
  ) {}

  /* ─── Session view ─────────────────────────────────────────────────────── */

  view(principal: AdminPrincipal): AdminSessionView {
    return {
      admin: {
        id: principal.adminId,
        email: principal.email,
        name: principal.name,
        role: principal.role,
        permissions: [...principal.permissions].sort(),
      },
      stage: principal.stage,
      mustChangePassword: principal.mustChangePassword,
      expiresAt: principal.expiresAt.toISOString(),
      idleExpiresAt: principal.idleExpiresAt.toISOString(),
      reauthUntil:
        principal.reauthAt && this.sessions.reauthFresh(principal)
          ? new Date(principal.reauthAt.getTime() + ADMIN_SESSION_RULES.reauthMs).toISOString()
          : null,
    };
  }

  /* ─── Step 1: password ─────────────────────────────────────────────────── */

  async login(
    input: { email: string; password: string; captchaToken?: string },
    request: Request,
    response: Response,
  ): Promise<{ stage: 'enroll' | 'totp' }> {
    await this.captcha.verify(input.captchaToken, clientIp(request, this.env.TRUST_CLOUDFLARE));
    await this.limitEmail(input.email);

    const admin = await this.prisma.adminUser.findUnique({ where: { email: input.email } });
    // Always one argon2 verification (dummy hash for an unknown email): same timing.
    const passwordOk = await verifyPassword(admin?.passwordHash ?? null, input.password);
    const now = this.clock.now();
    const locked = this.isLocked(admin, now);
    const actor = this.sessions.actor(request, null);

    if (!admin || !admin.isActive || locked || !passwordOk) {
      if (admin && admin.isActive && !passwordOk) {
        await this.recordFailure(admin.id, 'password', actor);
      } else {
        await this.audit.record(this.prisma, actor, {
          action: 'admin.login_failed',
          entityType: 'admin_user',
          entityId: admin?.id ?? null,
          after: {
            reason: (!admin
              ? 'unknown_email'
              : !admin.isActive
                ? 'disabled'
                : 'locked') satisfies FailureReason,
            ...(admin ? {} : { emailHash: pepperedHash(this.env.HASH_PEPPER, input.email) }),
          },
        });
      }
      throw loginFailed();
    }

    // A new token; the one the browser came with (if any) is revoked: no session fixation.
    const previous = this.sessions.readToken(request);
    const { token, expiresAt } = await this.prisma.$transaction(async (tx) => {
      if (previous) await this.revokeByToken(tx, previous);
      return this.sessions.create(tx, admin.id, request, 'pre-auth');
    });
    this.sessions.setCookie(response, token, expiresAt);
    return { stage: admin.totpEnabledAt ? 'totp' : 'enroll' };
  }

  /* ─── Step 2a: first login — enroll TOTP ──────────────────────────────── */

  async enrollStart(principal: AdminPrincipal): Promise<{ secret: string; otpauthUri: string }> {
    if (principal.stage !== 'enroll') {
      throw conflict('Two-factor authentication is already set up.');
    }
    const secret = newTotpSecret();
    // Only the pending slot: an unfinished setup never replaces anything.
    await this.prisma.adminUser.update({
      where: { id: principal.adminId },
      data: {
        totpPendingSecretEnc: encryptTotpSecret(
          secret,
          this.env.ADMIN_TOTP_ENCRYPTION_KEY,
          principal.adminId,
        ),
      },
    });
    return { secret, otpauthUri: totpUri(this.env.ADMIN_TOTP_ISSUER, principal.email, secret) };
  }

  async enrollConfirm(
    principal: AdminPrincipal,
    code: string,
    request: Request,
    response: Response,
  ): Promise<{ recoveryCodes: string[]; session: AdminSessionView }> {
    if (principal.stage !== 'enroll') {
      throw conflict('Two-factor authentication is already set up.');
    }
    const admin = await this.adminOrFail(principal, response);
    if (!admin.totpPendingSecretEnc) throw conflict('Start the authenticator setup first.');
    const pending = admin.totpPendingSecretEnc;
    const secret = decryptTotpSecret(pending, this.keys(), admin.id);
    const now = this.clock.now();
    const step = verifyTotp(secret, code, now, admin.totpLastUsedStep);
    const actor = this.sessions.actor(request, admin.id);
    if (step === null) return this.failSecondFactor(admin.id, 'totp_enroll', actor, response);

    const recoveryCodes = Array.from({ length: RECOVERY_CODE_COUNT }, newRecoveryCode);
    const started = await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.adminUser.updateMany({
        where: {
          id: admin.id,
          isActive: true,
          totpEnabledAt: null,
          totpPendingSecretEnc: { equals: pending },
          AND: [unlocked(now), stepAfter(step)],
        },
        data: {
          totpSecretEnc: pending,
          totpPendingSecretEnc: null,
          totpEnabledAt: now,
          totpLastUsedStep: BigInt(step),
          failedLoginCount: 0,
          lockedUntil: null,
          lastLoginAt: now,
        },
      });
      if (claimed.count !== 1) return null;
      await this.replaceRecoveryCodes(tx, admin.id, recoveryCodes);
      await this.audit.record(tx, actor, {
        action: 'admin.totp_enrolled',
        entityType: 'admin_user',
        entityId: admin.id,
      });
      return this.startFullSession(tx, principal, request, actor, 'admin.login');
    });
    if (!started) return this.failSecondFactor(admin.id, 'totp_enroll', actor, response);
    this.sessions.setCookie(response, started.token, started.expiresAt);
    return { recoveryCodes, session: await this.viewFor(started.token) };
  }

  /* ─── Step 2b: TOTP (or a recovery code) ──────────────────────────────── */

  async verify(
    principal: AdminPrincipal,
    factor: SecondFactor,
    request: Request,
    response: Response,
  ): Promise<AdminSessionView> {
    if (principal.stage !== 'totp') {
      throw conflict(
        principal.stage === 'enroll'
          ? 'Set up two-factor authentication first.'
          : 'You are already logged in.',
      );
    }
    const admin = await this.adminOrFail(principal, response);
    const actor = this.sessions.actor(request, admin.id);
    const now = this.clock.now();

    if (factor.recoveryCode !== undefined) {
      const normalized = normalizeRecoveryCode(factor.recoveryCode);
      const started = normalized
        ? await this.prisma.$transaction(async (tx) => {
            if (!(await this.useRecoveryCode(tx, admin.id, normalized, now))) return null;
            const reset = await tx.adminUser.updateMany({
              where: { id: admin.id, isActive: true, AND: [unlocked(now)] },
              data: { failedLoginCount: 0, lockedUntil: null, lastLoginAt: now },
            });
            if (reset.count !== 1) return null;
            const remaining = await tx.adminRecoveryCode.count({
              where: { adminUserId: admin.id, usedAt: null },
            });
            return this.startFullSession(
              tx,
              principal,
              request,
              actor,
              'admin.login_recovery_code',
              {
                remainingRecoveryCodes: remaining,
              },
            );
          })
        : null;
      if (!started) return this.failSecondFactor(admin.id, 'recovery_code', actor, response);
      this.sessions.setCookie(response, started.token, started.expiresAt);
      return this.viewFor(started.token);
    }

    const step = this.checkTotp(admin, factor.code ?? '', now);
    const started =
      step === null
        ? null
        : await this.prisma.$transaction(async (tx) => {
            if (!(await this.claimStep(tx, admin.id, step, now))) return null;
            return this.startFullSession(tx, principal, request, actor, 'admin.login');
          });
    if (!started) return this.failSecondFactor(admin.id, 'totp', actor, response);
    this.sessions.setCookie(response, started.token, started.expiresAt);
    return this.viewFor(started.token);
  }

  /* ─── Re-auth (sensitive actions) ─────────────────────────────────────── */

  async reauth(
    principal: AdminPrincipal,
    input: { password: string } & SecondFactor,
    request: Request,
    response: Response,
  ): Promise<{ reauthUntil: string }> {
    const admin = await this.adminOrFail(principal, response);
    const actor = this.sessions.actor(request, admin.id);
    const now = this.clock.now();
    const passwordOk = await verifyPassword(admin.passwordHash, input.password);
    const normalized =
      input.recoveryCode !== undefined ? normalizeRecoveryCode(input.recoveryCode) : null;
    const step =
      input.recoveryCode === undefined ? this.checkTotp(admin, input.code ?? '', now) : null;

    const ok =
      passwordOk &&
      (step !== null || normalized !== null) &&
      (await this.prisma.$transaction(async (tx) => {
        const second = normalized
          ? (await this.useRecoveryCode(tx, admin.id, normalized, now)) &&
            (
              await tx.adminUser.updateMany({
                where: { id: admin.id, isActive: true, AND: [unlocked(now)] },
                data: { failedLoginCount: 0, lockedUntil: null },
              })
            ).count === 1
          : await this.claimStep(tx, admin.id, step!, now);
        if (!second) return false;
        await tx.adminSession.update({
          where: { id: principal.sessionId },
          data: { reauthAt: now },
        });
        await this.audit.record(tx, actor, {
          action: normalized ? 'admin.reauth_recovery_code' : 'admin.reauth',
          entityType: 'admin_user',
          entityId: admin.id,
        });
        return true;
      }));
    if (!ok) {
      const failure = await this.recordFailure(admin.id, 'reauth', actor, principal.sessionId);
      if (failure.lockedNow) {
        // This session made the 5th failure: it ends; the admin's other sessions stay.
        this.sessions.clearCookie(response);
        throw loginFailed();
      }
      throw wrongReauth();
    }
    return { reauthUntil: new Date(now.getTime() + ADMIN_SESSION_RULES.reauthMs).toISOString() };
  }

  /* ─── Password ─────────────────────────────────────────────────────────── */

  async changePassword(
    principal: AdminPrincipal,
    newPassword: string,
    request: Request,
    response: Response,
  ): Promise<AdminSessionView> {
    const admin = await this.adminOrFail(principal, response);
    const problem =
      adminPasswordProblem(newPassword, admin.email) ??
      ((await verifyPassword(admin.passwordHash, newPassword))
        ? 'Choose a password different from the current one.'
        : null);
    if (problem) {
      throw new AppException(
        422,
        ErrorCode.VALIDATION_FAILED,
        'Some details are missing or invalid.',
        { fieldErrors: { newPassword: [problem] } },
      );
    }
    const passwordHash = await hashPassword(newPassword);
    const actor = this.sessions.actor(request, admin.id);
    const now = this.clock.now();
    const started = await this.prisma.$transaction(async (tx) => {
      await tx.adminUser.update({
        where: { id: admin.id },
        data: { passwordHash, passwordChangedAt: now, mustChangePassword: false },
      });
      // Every other browser is signed out; this one gets a new token.
      await this.sessions.revokeAll(tx, admin.id);
      await this.audit.record(tx, actor, {
        action: 'admin.password_changed',
        entityType: 'admin_user',
        entityId: admin.id,
        before: { mustChangePassword: admin.mustChangePassword },
        after: { mustChangePassword: false },
      });
      return this.sessions.create(tx, admin.id, request, 'full');
    });
    this.sessions.setCookie(response, started.token, started.expiresAt);
    return this.viewFor(started.token);
  }

  /* ─── Logout, sessions, recovery codes, own 2FA reset ─────────────────── */

  async logout(request: Request, response: Response, principal: AdminPrincipal): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await this.sessions.revoke(tx, principal.sessionId);
      await this.audit.record(tx, this.sessions.actor(request, principal.adminId), {
        action: 'admin.logout',
        entityType: 'admin_session',
        entityId: principal.sessionId,
      });
    });
    this.sessions.clearCookie(response);
  }

  async logoutAll(request: Request, response: Response, principal: AdminPrincipal) {
    await this.prisma.$transaction(async (tx) => {
      const count = await this.sessions.revokeAll(tx, principal.adminId);
      await this.audit.record(tx, this.sessions.actor(request, principal.adminId), {
        action: 'admin.logout_all',
        entityType: 'admin_user',
        entityId: principal.adminId,
        after: { revokedSessions: count },
      });
    });
    this.sessions.clearCookie(response);
  }

  async listSessions(principal: AdminPrincipal) {
    const rows = await this.sessions.listLive(principal.adminId);
    return rows.map((row) => ({
      id: row.id,
      current: row.id === principal.sessionId,
      twoFactorDone: row.mfaVerifiedAt !== null,
      createdAt: row.createdAt.toISOString(),
      lastActivityAt: row.lastActivityAt.toISOString(),
      userAgent: row.userAgent,
      ip: row.ip,
    }));
  }

  async revokeSession(
    principal: AdminPrincipal,
    sessionId: string,
    request: Request,
    response: Response,
  ): Promise<void> {
    const revoked = await this.prisma.$transaction(async (tx) => {
      const result = await tx.adminSession.updateMany({
        where: { id: sessionId, adminUserId: principal.adminId, revokedAt: null },
        data: { revokedAt: this.clock.now() },
      });
      if (result.count !== 1) return false;
      await this.audit.record(tx, this.sessions.actor(request, principal.adminId), {
        action: 'admin.session_revoked',
        entityType: 'admin_session',
        entityId: sessionId,
      });
      return true;
    });
    if (!revoked) throw new AppException(404, ErrorCode.NOT_FOUND, 'Session not found.');
    if (sessionId === principal.sessionId) this.sessions.clearCookie(response);
  }

  async regenerateRecoveryCodes(principal: AdminPrincipal, request: Request) {
    const recoveryCodes = Array.from({ length: RECOVERY_CODE_COUNT }, newRecoveryCode);
    await this.prisma.$transaction(async (tx) => {
      await this.replaceRecoveryCodes(tx, principal.adminId, recoveryCodes);
      await this.audit.record(tx, this.sessions.actor(request, principal.adminId), {
        action: 'admin.recovery_codes_regenerated',
        entityType: 'admin_user',
        entityId: principal.adminId,
      });
    });
    return { recoveryCodes };
  }

  /** Own 2FA reset (lost phone, with a recovery code re-auth): signed out, enroll at next login. */
  async resetOwnTotp(principal: AdminPrincipal, request: Request, response: Response) {
    await this.prisma.$transaction(async (tx) => {
      await this.clearTotp(tx, principal.adminId);
      await this.audit.record(tx, this.sessions.actor(request, principal.adminId), {
        action: 'admin.totp_reset',
        entityType: 'admin_user',
        entityId: principal.adminId,
        after: { by: 'self' },
      });
    });
    this.sessions.clearCookie(response);
  }

  /** Clears TOTP, pending secret and recovery codes; revokes every session. */
  async clearTotp(tx: Prisma.TransactionClient, adminId: string): Promise<void> {
    await tx.adminUser.update({
      where: { id: adminId },
      data: {
        totpSecretEnc: null,
        totpPendingSecretEnc: null,
        totpEnabledAt: null,
        totpLastUsedStep: null,
      },
    });
    await tx.adminRecoveryCode.deleteMany({ where: { adminUserId: adminId } });
    await this.sessions.revokeAll(tx, adminId);
  }

  /* ─── Internals ────────────────────────────────────────────────────────── */

  private keys(): Buffer[] {
    const previous = this.env.ADMIN_TOTP_ENCRYPTION_KEY_PREVIOUS;
    return previous
      ? [this.env.ADMIN_TOTP_ENCRYPTION_KEY, previous]
      : [this.env.ADMIN_TOTP_ENCRYPTION_KEY];
  }

  private isLocked(admin: Pick<AdminUser, 'lockedUntil'> | null, now: Date): boolean {
    return !!admin?.lockedUntil && admin.lockedUntil.getTime() > now.getTime();
  }

  private checkTotp(admin: AdminUser, code: string, now: Date): number | null {
    if (!admin.totpSecretEnc) return null;
    const secret = decryptTotpSecret(admin.totpSecretEnc, this.keys(), admin.id);
    return verifyTotp(secret, code, now, admin.totpLastUsedStep);
  }

  /**
   * The admin of a session. Disabled since the request began → every session ends. Locked → a
   * pre-2FA session ends (login is blocked); a full session continues (re-auth simply fails
   * while locked, without counting).
   */
  private async adminOrFail(principal: AdminPrincipal, response: Response): Promise<AdminUser> {
    const admin = await this.prisma.adminUser.findUniqueOrThrow({
      where: { id: principal.adminId },
    });
    if (!admin.isActive) {
      await this.sessions.revokeAll(this.prisma, admin.id);
      this.sessions.clearCookie(response);
      throw loginFailed();
    }
    if (principal.stage !== 'active' && this.isLocked(admin, this.clock.now())) {
      await this.sessions.revoke(this.prisma, principal.sessionId);
      this.sessions.clearCookie(response);
      throw loginFailed();
    }
    return admin;
  }

  /**
   * Accepts the TOTP step at most once (also across sessions), only while unlocked, and resets
   * the failure counter (a 2FA pass).
   */
  private async claimStep(
    tx: Prisma.TransactionClient,
    adminId: string,
    step: number,
    now: Date,
  ): Promise<boolean> {
    const claimed = await tx.adminUser.updateMany({
      where: { id: adminId, isActive: true, AND: [unlocked(now), stepAfter(step)] },
      data: {
        totpLastUsedStep: BigInt(step),
        failedLoginCount: 0,
        lockedUntil: null,
        lastLoginAt: now,
      },
    });
    return claimed.count === 1;
  }

  private async useRecoveryCode(
    tx: Prisma.TransactionClient,
    adminId: string,
    normalized: string,
    now: Date,
  ): Promise<boolean> {
    const used = await tx.adminRecoveryCode.updateMany({
      where: {
        adminUserId: adminId,
        codeHash: hashRecoveryCode(this.env.HASH_PEPPER, normalized),
        usedAt: null,
      },
      data: { usedAt: now },
    });
    return used.count === 1;
  }

  private async replaceRecoveryCodes(
    tx: Prisma.TransactionClient,
    adminId: string,
    codes: string[],
  ): Promise<void> {
    await tx.adminRecoveryCode.deleteMany({ where: { adminUserId: adminId } });
    await tx.adminRecoveryCode.createMany({
      data: codes.map((code) => ({
        adminUserId: adminId,
        codeHash: hashRecoveryCode(this.env.HASH_PEPPER, normalizeRecoveryCode(code)!),
      })),
    });
  }

  /** Pre-2FA session → full session (new token), with the login audit row. */
  private async startFullSession(
    tx: Prisma.TransactionClient,
    principal: AdminPrincipal,
    request: Request,
    actor: AuditActor,
    action: 'admin.login' | 'admin.login_recovery_code',
    after?: Record<string, unknown>,
  ) {
    await this.sessions.revoke(tx, principal.sessionId);
    const started = await this.sessions.create(tx, principal.adminId, request, 'full');
    await this.audit.record(tx, actor, {
      action,
      entityType: 'admin_user',
      entityId: principal.adminId,
      after: { sessionId: started.sessionId, ...after },
    });
    return started;
  }

  private async failSecondFactor(
    adminId: string,
    reason: FailureReason,
    actor: AuditActor,
    response: Response,
  ): Promise<never> {
    if ((await this.recordFailure(adminId, reason, actor)).locked) {
      // Pre-2FA sessions end with the lock (this one included).
      this.sessions.clearCookie(response);
      throw loginFailed();
    }
    throw wrongCode();
  }

  /**
   * One failure, atomically: the row update serializes concurrent failures, so none is lost.
   * While locked nothing changes (no count, no extension); a lock that has run out restarts the
   * count at 1. The failure that reaches the limit sets the lock and ends the pre-2FA sessions
   * (plus `endSessionId`, the re-auth session that failed). Full sessions are not touched.
   */
  private async recordFailure(
    adminId: string,
    reason: FailureReason,
    actor: AuditActor,
    endSessionId?: string,
  ): Promise<{ locked: boolean; lockedNow: boolean }> {
    const now = this.clock.now();
    const lockUntil = new Date(now.getTime() + ADMIN_LOCKOUT.lockMs);
    return this.prisma.$transaction(async (tx) => {
      // SET expressions see the OLD row: a non-null locked_until here is an expired lock.
      const [row] = await tx.$queryRaw<Array<{ count: number; locked: boolean }>>`
        UPDATE admin_users
        SET failed_login_count = CASE WHEN locked_until IS NOT NULL THEN 1
                                      ELSE failed_login_count + 1 END,
            locked_until = CASE WHEN locked_until IS NULL
                                     AND failed_login_count + 1 >= ${ADMIN_LOCKOUT.failures}
                                THEN ${lockUntil}::timestamptz ELSE NULL END,
            updated_at = ${now}
        WHERE id = ${adminId}::uuid AND (locked_until IS NULL OR locked_until <= ${now})
        RETURNING failed_login_count AS count, locked_until IS NOT NULL AS locked`;
      if (!row) {
        // Already locked: recorded, nothing else changes.
        await this.audit.record(tx, actor, {
          action: 'admin.login_failed',
          entityType: 'admin_user',
          entityId: adminId,
          after: { reason, whileLocked: true },
        });
        return { locked: true, lockedNow: false };
      }
      await this.audit.record(tx, actor, {
        action: 'admin.login_failed',
        entityType: 'admin_user',
        entityId: adminId,
        after: { reason, failedCount: row.count },
      });
      if (!row.locked) return { locked: false, lockedNow: false };
      const revoked = await this.sessions.revokePreAuth(tx, adminId);
      if (endSessionId) await this.sessions.revoke(tx, endSessionId);
      await this.audit.record(tx, actor, {
        action: 'admin.locked',
        entityType: 'admin_user',
        entityId: adminId,
        after: {
          lockedUntil: lockUntil.toISOString(),
          revokedPreAuthSessions: revoked,
          ...(endSessionId ? { endedSessionId: endSessionId } : {}),
        },
      });
      return { locked: true, lockedNow: true };
    });
  }

  private async revokeByToken(tx: Prisma.TransactionClient, token: string): Promise<void> {
    const principal = await this.sessions.lookup(token);
    if (principal) await this.sessions.revoke(tx, principal.sessionId);
  }

  private async viewFor(token: string): Promise<AdminSessionView> {
    const principal = await this.sessions.lookup(token);
    if (!principal) throw new Error('session just created is not live');
    return this.view(principal);
  }

  private async limitEmail(email: string): Promise<void> {
    let allowed: boolean;
    try {
      const result = await this.limits.hit(
        EMAIL_LIMIT.name,
        pepperedHash(this.env.HASH_PEPPER, email),
        EMAIL_LIMIT.limit,
        EMAIL_LIMIT.windowSeconds,
      );
      allowed = result.allowed;
    } catch (error) {
      this.logger.warn(`Admin login limit unavailable: ${(error as Error).message}`);
      throw serviceUnavailable();
    }
    if (!allowed) throw loginFailed();
  }
}

const unlocked = (now: Date): Prisma.AdminUserWhereInput => ({
  OR: [{ lockedUntil: null }, { lockedUntil: { lte: now } }],
});
const stepAfter = (step: number): Prisma.AdminUserWhereInput => ({
  OR: [{ totpLastUsedStep: null }, { totpLastUsedStep: { lt: BigInt(step) } }],
});
