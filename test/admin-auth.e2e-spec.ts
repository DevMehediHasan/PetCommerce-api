import type { NestExpressApplication } from '@nestjs/platform-express';
import { ModulesContainer } from '@nestjs/core';
import { Redis } from 'ioredis';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { seedDemo } from '../prisma/seed/demo.js';
import { API_PREFIX, createApp } from '../src/bootstrap.js';
import { createAdmin, resetAdminTwoFactor } from '../src/cli/admin-cli.js';
import type { PrismaClient } from '../src/generated/prisma/client.js';
import {
  ADMIN_ACCESS_KEY,
  ADMIN_REAUTH_KEY,
  type AdminAccess,
} from '../src/modules/admin/admin-access.js';
import { isAdminController } from '../src/modules/admin/admin-auth.guard.js';
import { AdminUsersService } from '../src/modules/admin/admin-users.service.js';
import { type AdminRoleCode, ROLES } from '../src/modules/admin/permissions.js';
import { encryptTotpSecret, newTotpSecret, totpCode } from '../src/modules/admin/totp.js';
import { AuditService } from '../src/modules/audit-log/audit.service.js';
import { hashPassword } from '../src/modules/customers/passwords.js';
import { type Browser, browser, newCustomer } from './helpers/customer.js';
import { createTestPrisma, truncateAll } from './helpers/db.js';
import { TEST_TOTP_KEY, testEnv } from './helpers/test-env.js';

const START = Date.parse('2026-12-25T06:00:00.000Z');
let nowMs = START;
const clock = { now: () => new Date(nowMs) };
const env = testEnv({ RATE_LIMIT_GLOBAL_PER_MINUTE: '100000' });
const KEY = Buffer.from(TEST_TOTP_KEY, 'base64');
const PASSWORD = 'Correct-Horse-Battery-42';
const GENERIC = {
  code: 'INVALID_CREDENTIALS',
  message: 'Email or password is incorrect, or the account is temporarily locked. Try again later.',
};

let prisma: PrismaClient;
let app: NestExpressApplication;
let redis: Redis;

let counter = 0;
interface TestAdmin {
  id: string;
  email: string;
  password: string;
  secret: string | null;
}

/** A new admin straight in the DB; enrolled = TOTP already set up (known secret). */
async function makeAdmin(
  role: AdminRoleCode,
  options: { enrolled?: boolean; mustChangePassword?: boolean } = {},
): Promise<TestAdmin> {
  const email = `admin${++counter}-${role}@shop.test`;
  const roleRow = await prisma.role.findUniqueOrThrow({ where: { code: role } });
  const row = await prisma.adminUser.create({
    data: {
      email,
      name: `Admin ${counter}`,
      roleId: roleRow.id,
      passwordHash: await hashPassword(PASSWORD),
      mustChangePassword: options.mustChangePassword ?? false,
    },
  });
  let secret: string | null = null;
  if (options.enrolled ?? true) {
    secret = newTotpSecret();
    await prisma.adminUser.update({
      where: { id: row.id },
      data: {
        totpSecretEnc: encryptTotpSecret(secret, KEY, row.id),
        totpEnabledAt: new Date(nowMs),
      },
    });
  }
  return { id: row.id, email, password: PASSWORD, secret };
}

/** The next time step's code (the clock moves 30 s: every code is a new step). */
function nextCode(admin: TestAdmin): string {
  nowMs += 30_000;
  return totpCode(admin.secret!, new Date(nowMs));
}

const login = (b: Browser, admin: { email: string }, password = PASSWORD) =>
  b.post('/admin/auth/login', { email: admin.email, password, captchaToken: 'test' });

async function fullLogin(admin: TestAdmin): Promise<Browser> {
  const b = await browser(app);
  await login(b, admin).expect(200);
  await b.post('/admin/auth/totp/verify', { code: nextCode(admin) }).expect(200);
  return b;
}

const cookieOf = (b: Browser) =>
  b.agent.jar
    .getCookies({ domain: '127.0.0.1', path: '/', secure: false, script: false })
    .find((c) => c.name === 'ps_admin_session')?.value;

const adminRow = (id: string) => prisma.adminUser.findUniqueOrThrow({ where: { id } });
const auditOf = (entityId: string) =>
  prisma.auditLog.findMany({ where: { entityId }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] });
const errorOf = (res: request.Response) => ({ status: res.status, code: res.body?.code as string });

beforeAll(async () => {
  prisma = createTestPrisma();
  await truncateAll(prisma);
  await seedDemo(prisma);
  redis = new Redis(env.REDIS_URL);
  app = await createApp(env, { clock });
  await app.init();
}, 120_000);

beforeEach(async () => {
  await redis.flushdb();
  nowMs = START;
});

afterAll(async () => {
  await app?.close();
  await redis?.quit();
  await prisma?.$disconnect();
});

/* ─── Login ────────────────────────────────────────────────────────────── */

describe('admin login', () => {
  it('logged out: GET session is 200 null', async () => {
    const b = await browser(app);
    const res = await b.get('/admin/auth/session').expect(200);
    expect(res.text).toBe('null');
  });

  it('unknown email, wrong password, disabled and locked: identical status, code and message', async () => {
    const wrong = await makeAdmin('editor');
    const disabled = await makeAdmin('editor');
    await prisma.adminUser.update({ where: { id: disabled.id }, data: { isActive: false } });
    const locked = await makeAdmin('editor');
    await prisma.adminUser.update({
      where: { id: locked.id },
      data: { lockedUntil: new Date(nowMs + 60_000), failedLoginCount: 5 },
    });
    const b = await browser(app);
    const answers = [
      await login(b, { email: 'nobody@shop.test' }),
      await login(b, wrong, 'Wrong-Password-123'),
      await login(b, disabled),
      await login(b, locked),
    ];
    for (const res of answers) {
      expect(res.status).toBe(401);
      expect(res.body).toEqual(GENERIC);
    }
    const unknown = await prisma.auditLog.findFirstOrThrow({
      where: { action: 'admin.login_failed', entityId: null },
      orderBy: { createdAt: 'desc' },
    });
    expect(unknown.after).toMatchObject({ reason: 'unknown_email' });
    expect(JSON.stringify(unknown.after)).not.toContain('nobody@shop.test');
    expect(unknown.ip).toBeTruthy();
  });

  it('captcha and CSRF are required', async () => {
    const admin = await makeAdmin('editor');
    const b = await browser(app);
    const noCaptcha = await b.post('/admin/auth/login', { email: admin.email, password: PASSWORD });
    expect(errorOf(noCaptcha)).toEqual({ status: 400, code: 'CAPTCHA_REQUIRED' });
    const noCsrf = await request(app.getHttpServer())
      .post(`/${API_PREFIX}/admin/auth/login`)
      .send({ email: admin.email, password: PASSWORD, captchaToken: 't' });
    expect(errorOf(noCsrf)).toEqual({ status: 403, code: 'CSRF_FAILED' });
  });

  it('Redis down: login answers 503 (fail closed)', async () => {
    const down = await createApp(
      testEnv({ RATE_LIMIT_GLOBAL_PER_MINUTE: '10000', REDIS_URL: 'redis://127.0.0.1:1' }),
      { clock },
    );
    await down.init();
    try {
      const b = await browser(down);
      const res = await login(b, { email: 'x@shop.test' });
      expect(errorOf(res)).toEqual({ status: 503, code: 'SERVICE_UNAVAILABLE' });
    } finally {
      await down.close();
    }
  });

  it('customer and admin sessions never cross', async () => {
    const admin = await makeAdmin('admin');
    const b = await fullLogin(admin);
    expect(errorOf(await b.get('/me/addresses'))).toEqual({ status: 401, code: 'UNAUTHENTICATED' });
    const { b: customer } = await newCustomer(app, '01912345001');
    expect(errorOf(await customer.get('/admin/audit-logs'))).toEqual({
      status: 401,
      code: 'UNAUTHENTICATED',
    });
    const set = (await login(await browser(app), admin)).headers[
      'set-cookie'
    ] as unknown as string[];
    const cookie = set.find((c) => c.startsWith('ps_admin_session='))!;
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Strict/);
    expect(cookie).toMatch(/Path=\//);
  });
});

/* ─── Lockout ──────────────────────────────────────────────────────────── */

describe('lockout', () => {
  it('right password + wrong TOTP, a NEW login each time: locked at the 5th failure', async () => {
    const admin = await makeAdmin('editor');
    const statuses: string[] = [];
    for (let i = 1; i <= 5; i++) {
      const b = await browser(app);
      expect((await login(b, admin).expect(200)).body).toEqual({ stage: 'totp' });
      const res = await b.post('/admin/auth/totp/verify', { code: '000000' });
      statuses.push(`${res.status} ${res.body.code}`);
    }
    expect(statuses).toEqual([
      '400 INVALID_TOTP_CODE',
      '400 INVALID_TOTP_CODE',
      '400 INVALID_TOTP_CODE',
      '400 INVALID_TOTP_CODE',
      '401 INVALID_CREDENTIALS',
    ]);
    const row = await adminRow(admin.id);
    expect(row.failedLoginCount).toBe(5);
    expect(row.lockedUntil!.getTime()).toBe(nowMs + 15 * 60_000);
    // Locked: even the right password gets the generic answer.
    expect((await login(await browser(app), admin)).body).toEqual(GENERIC);
    // 15 minutes later: password + TOTP pass, the counter is reset.
    nowMs += 15 * 60_000 + 1000;
    await fullLogin(admin);
    expect(await adminRow(admin.id)).toMatchObject({ failedLoginCount: 0, lockedUntil: null });
  });

  it('a correct password does not reset the counter; TOTP failures add to it', async () => {
    const admin = await makeAdmin('editor');
    for (let i = 0; i < 3; i++)
      await login(await browser(app), admin, 'Wrong-Password-1').expect(401);
    const b = await browser(app);
    await login(b, admin).expect(200);
    expect((await adminRow(admin.id)).failedLoginCount).toBe(3);
    await b.post('/admin/auth/totp/verify', { code: '000000' }).expect(400);
    const fifth = await b.post('/admin/auth/totp/verify', { code: '000000' });
    expect(fifth.body).toEqual(GENERIC);
    expect((await adminRow(admin.id)).lockedUntil).not.toBeNull();
    // The pre-2FA session is gone with the lock.
    expect(errorOf(await b.post('/admin/auth/totp/verify', { code: nextCode(admin) }))).toEqual({
      status: 401,
      code: 'UNAUTHENTICATED',
    });
  });

  it('10 wrong logins at the same moment: none lost; the lock stops counting at 5', async () => {
    const admin = await makeAdmin('editor');
    const b = await browser(app);
    const results = await Promise.all(
      Array.from({ length: 10 }, () => login(b, admin, 'Wrong-Password-9')),
    );
    expect(results.every((r) => r.status === 401)).toBe(true);
    const row = await adminRow(admin.id);
    expect(row.failedLoginCount).toBe(5);
    expect(row.lockedUntil!.getTime()).toBe(nowMs + 15 * 60_000);
    const failures = await prisma.auditLog.findMany({
      where: { entityId: admin.id, action: 'admin.login_failed' },
    });
    // Every attempt is recorded: 5 counted, 5 hit the lock.
    expect(failures).toHaveLength(10);
    expect(failures.filter((f) => (f.after as { whileLocked?: boolean }).whileLocked)).toHaveLength(
      5,
    );
  });

  it('full session keeps working while outsiders lock the account; new logins are refused', async () => {
    const admin = await makeAdmin('admin');
    const b = await fullLogin(admin);
    const pending = await browser(app);
    await login(pending, admin).expect(200); // a pre-2FA session
    const outsider = await browser(app);
    const attempts = await Promise.all(
      Array.from({ length: 10 }, () => login(outsider, admin, 'Wrong-Password-2')),
    );
    expect(attempts.every((r) => r.status === 401)).toBe(true);
    await b.get('/admin/auth/sessions').expect(200);
    await b.get('/admin/audit-logs').expect(200);
    expect((await pending.post('/admin/auth/totp/verify', { code: nextCode(admin) })).status).toBe(
      401,
    );
    expect((await login(await browser(app), admin)).body).toEqual(GENERIC);
    expect(
      await prisma.auditLog.count({ where: { entityId: admin.id, action: 'admin.locked' } }),
    ).toBe(1);
  });

  it('attempts during the lock do not extend it; afterwards the count starts from 0', async () => {
    const admin = await makeAdmin('editor');
    for (let i = 0; i < 5; i++)
      await login(await browser(app), admin, 'Wrong-Password-3').expect(401);
    const lockedUntil = (await adminRow(admin.id)).lockedUntil!.getTime();
    nowMs += 10 * 60_000;
    await login(await browser(app), admin, 'Wrong-Password-3').expect(401);
    expect(await adminRow(admin.id)).toMatchObject({ failedLoginCount: 5 });
    expect((await adminRow(admin.id)).lockedUntil!.getTime()).toBe(lockedUntil);
    nowMs = lockedUntil + 1000;
    await login(await browser(app), admin, 'Wrong-Password-3').expect(401);
    expect(await adminRow(admin.id)).toMatchObject({ failedLoginCount: 1, lockedUntil: null });
    for (let i = 0; i < 3; i++)
      await login(await browser(app), admin, 'Wrong-Password-3').expect(401);
    expect((await adminRow(admin.id)).lockedUntil).toBeNull();
    await login(await browser(app), admin, 'Wrong-Password-3').expect(401);
    expect((await adminRow(admin.id)).lockedUntil).not.toBeNull();
  });

  it('re-auth: 5 wrong → only THAT session ends + account locked; other full sessions stay', async () => {
    const admin = await makeAdmin('admin');
    const attacker = await fullLogin(admin); // e.g. an unattended browser
    const other = await fullLogin(admin);
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      const res = await attacker.post('/admin/auth/reauth', { password: 'guess', code: '000000' });
      statuses.push(res.status);
    }
    expect(statuses).toEqual([400, 400, 400, 400, 401]);
    expect((await attacker.get('/admin/auth/sessions')).status).toBe(401);
    await other.get('/admin/auth/sessions').expect(200);
    expect((await login(await browser(app), admin)).body).toEqual(GENERIC);
    // While locked, re-auth from the surviving session fails without counting or ending it.
    const blocked = await other.post('/admin/auth/reauth', {
      password: PASSWORD,
      code: nextCode(admin),
    });
    expect(errorOf(blocked)).toEqual({ status: 400, code: 'INVALID_CREDENTIALS' });
    await other.get('/admin/auth/sessions').expect(200);
    expect((await adminRow(admin.id)).failedLoginCount).toBe(5);
  });
});

/* ─── Enrollment, forced password change ─────────────────────────────── */

describe('first login', () => {
  it('enroll is mandatory; the secret is stored encrypted; recovery codes shown once; token rotated', async () => {
    const admin = await makeAdmin('admin', { enrolled: false });
    const b = await browser(app);
    expect((await login(b, admin).expect(200)).body).toEqual({ stage: 'enroll' });
    const preToken = cookieOf(b);
    expect(errorOf(await b.get('/admin/audit-logs'))).toEqual({
      status: 403,
      code: 'TOTP_ENROLLMENT_REQUIRED',
    });
    expect((await b.get('/admin/auth/session').expect(200)).body).toMatchObject({
      stage: 'enroll',
    });
    expect(errorOf(await b.post('/admin/auth/totp/verify', { code: '123456' }))).toEqual({
      status: 409,
      code: 'CONFLICT',
    });

    const started = (await b.post('/admin/auth/totp/enroll/start').expect(200)).body as {
      secret: string;
      otpauthUri: string;
    };
    expect(started.otpauthUri).toContain(`secret=${started.secret}`);
    const pending = await adminRow(admin.id);
    expect(pending.totpSecretEnc).toBeNull();
    expect(Buffer.from(pending.totpPendingSecretEnc!).includes(Buffer.from(started.secret))).toBe(
      false,
    );

    await b.post('/admin/auth/totp/enroll/confirm', { code: '000000' }).expect(400);
    nowMs += 30_000;
    const confirmed = await b
      .post('/admin/auth/totp/enroll/confirm', { code: totpCode(started.secret, new Date(nowMs)) })
      .expect(200);
    const codes = confirmed.body.recoveryCodes as string[];
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    expect(confirmed.body.session).toMatchObject({ stage: 'active', admin: { role: 'admin' } });
    const row = await adminRow(admin.id);
    expect(row.totpEnabledAt).not.toBeNull();
    expect(row.totpPendingSecretEnc).toBeNull();
    expect(row.failedLoginCount).toBe(0);
    const stored = await prisma.adminRecoveryCode.findMany({ where: { adminUserId: admin.id } });
    expect(stored).toHaveLength(10);
    for (const code of codes) {
      expect(stored.some((s) => s.codeHash.includes(code.replace(/-/g, '')))).toBe(false);
    }
    // New token after 2FA; the pre-2FA one is dead.
    expect(cookieOf(b)).not.toBe(preToken);
    const old = await request(app.getHttpServer())
      .get(`/${API_PREFIX}/admin/auth/sessions`)
      .set('Cookie', `ps_admin_session=${preToken}`);
    expect(old.status).toBe(401);
    await b.get('/admin/audit-logs').expect(200);
    // Enrolling again is not possible.
    expect(errorOf(await b.post('/admin/auth/totp/enroll/start'))).toEqual({
      status: 409,
      code: 'CONFLICT',
    });
  });

  it('must change password: enroll first, then only the password change, then everything', async () => {
    const admin = await makeAdmin('admin', { enrolled: false, mustChangePassword: true });
    const b = await browser(app);
    await login(b, admin).expect(200);
    expect(
      errorOf(await b.post('/admin/auth/password', { newPassword: 'A-New-Strong-Pass-1' })),
    ).toEqual({
      status: 403,
      code: 'TOTP_ENROLLMENT_REQUIRED',
    });
    const { secret } = (await b.post('/admin/auth/totp/enroll/start').expect(200)).body as {
      secret: string;
    };
    nowMs += 30_000;
    await b
      .post('/admin/auth/totp/enroll/confirm', { code: totpCode(secret, new Date(nowMs)) })
      .expect(200);
    const session = (await b.get('/admin/auth/session').expect(200)).body;
    expect(session).toMatchObject({ stage: 'active', mustChangePassword: true });
    expect(errorOf(await b.get('/admin/admin-users'))).toEqual({
      status: 403,
      code: 'PASSWORD_CHANGE_REQUIRED',
    });
    expect(errorOf(await b.get('/admin/auth/sessions'))).toEqual({
      status: 403,
      code: 'PASSWORD_CHANGE_REQUIRED',
    });
    const weak = await b.post('/admin/auth/password', { newPassword: 'password-1234' });
    expect(errorOf(weak)).toEqual({ status: 422, code: 'VALIDATION_FAILED' });
    const before = cookieOf(b);
    await b.post('/admin/auth/password', { newPassword: 'A-New-Strong-Pass-1' }).expect(200);
    expect(cookieOf(b)).not.toBe(before);
    await b.get('/admin/admin-users').expect(200);
    const row = await adminRow(admin.id);
    expect(row.mustChangePassword).toBe(false);
    // The new password works, the old one not.
    await login(await browser(app), admin, 'A-New-Strong-Pass-1').expect(200);
    await login(await browser(app), admin, PASSWORD).expect(401);
  });
});

/* ─── Sessions ─────────────────────────────────────────────────────────── */

describe('admin sessions', () => {
  it('idle 30 min and absolute 12 h; last_activity_at written at most once a minute', async () => {
    const admin = await makeAdmin('admin');
    const b = await fullLogin(admin);
    const session = await prisma.adminSession.findFirstOrThrow({
      where: { adminUserId: admin.id, revokedAt: null, mfaVerifiedAt: { not: null } },
    });
    nowMs += 20_000;
    await b.get('/admin/auth/sessions').expect(200);
    expect(
      (await prisma.adminSession.findUniqueOrThrow({ where: { id: session.id } })).lastActivityAt,
    ).toEqual(session.lastActivityAt);
    nowMs += 60_000;
    await b.get('/admin/auth/sessions').expect(200);
    expect(
      (
        await prisma.adminSession.findUniqueOrThrow({ where: { id: session.id } })
      ).lastActivityAt.getTime(),
    ).toBe(nowMs);
    // Active every 20 minutes: alive until the absolute limit.
    const loginAt = session.createdAt.getTime();
    while (nowMs + 20 * 60_000 < loginAt + 12 * 3600_000) {
      nowMs += 20 * 60_000;
      await b.get('/admin/auth/sessions').expect(200);
    }
    nowMs = loginAt + 12 * 3600_000 + 1;
    expect((await b.get('/admin/auth/sessions')).status).toBe(401);

    const idle = await fullLogin(admin);
    nowMs += 30 * 60_000 + 1;
    expect(errorOf(await idle.get('/admin/auth/sessions'))).toEqual({
      status: 401,
      code: 'UNAUTHENTICATED',
    });
  });

  it('logout ends this session; logout-all ends every session', async () => {
    const admin = await makeAdmin('admin');
    const one = await fullLogin(admin);
    const two = await fullLogin(admin);
    const three = await fullLogin(admin);
    await one.post('/admin/auth/logout').expect(204);
    expect((await one.get('/admin/auth/sessions')).status).toBe(401);
    const list = (await two.get('/admin/auth/sessions').expect(200)).body as Array<{
      current: boolean;
    }>;
    expect(list.filter((s) => s.current)).toHaveLength(1);
    await two.post('/admin/auth/logout-all').expect(204);
    expect((await two.get('/admin/auth/sessions')).status).toBe(401);
    expect((await three.get('/admin/auth/sessions')).status).toBe(401);
  });

  it('disable: the very next request after the commit is 401, even with requests in flight', async () => {
    const boss = await makeAdmin('admin');
    const target = await makeAdmin('manager');
    const bossB = await fullLogin(boss);
    const targetB = await fullLogin(target);
    const inFlight = Promise.all(
      Array.from({ length: 10 }, () => targetB.get('/admin/audit-logs')),
    );
    const disabled = await bossB.post(`/admin/admin-users/${target.id}/disable`);
    expect(disabled.status).toBe(200);
    const during = (await inFlight).map((r) => r.status);
    const after = await Promise.all(
      Array.from({ length: 10 }, () => targetB.get('/admin/audit-logs')),
    );
    expect(after.map((r) => r.status)).toEqual(Array(10).fill(401));
    expect(during.every((s) => s === 200 || s === 401)).toBe(true);
    expect(errorOf(await login(await browser(app), target))).toEqual({
      status: 401,
      code: 'INVALID_CREDENTIALS',
    });
  });

  it('a role change takes effect on the next request', async () => {
    const boss = await makeAdmin('admin');
    const editor = await makeAdmin('editor');
    const bossB = await fullLogin(boss);
    const editorB = await fullLogin(editor);
    expect(errorOf(await editorB.get('/admin/audit-logs'))).toEqual({
      status: 403,
      code: 'FORBIDDEN',
    });
    await bossB.patch(`/admin/admin-users/${editor.id}`, { role: 'manager' }).expect(200);
    await editorB.get('/admin/audit-logs').expect(200);
  });
});

/* ─── Re-auth, TOTP replay, recovery codes ────────────────────────────── */

describe('re-auth and second factor', () => {
  it('sensitive actions need re-auth; the TOTP code used at login is rejected there (replay)', async () => {
    const admin = await makeAdmin('admin');
    const b = await browser(app);
    await login(b, admin).expect(200);
    const loginCode = nextCode(admin);
    await b.post('/admin/auth/totp/verify', { code: loginCode }).expect(200);
    nowMs += 6 * 60_000;
    expect(errorOf(await b.post('/admin/auth/recovery-codes'))).toEqual({
      status: 403,
      code: 'REAUTH_REQUIRED',
    });
    // The same code (same time step) is never accepted twice.
    nowMs -= 6 * 60_000;
    const replay = await b.post('/admin/auth/reauth', { password: PASSWORD, code: loginCode });
    expect(errorOf(replay)).toEqual({ status: 400, code: 'INVALID_CREDENTIALS' });
    nowMs += 6 * 60_000;
    const wrongPassword = await b.post('/admin/auth/reauth', {
      password: 'nope',
      code: nextCode(admin),
    });
    expect(errorOf(wrongPassword)).toEqual({ status: 400, code: 'INVALID_CREDENTIALS' });
    expect((await adminRow(admin.id)).failedLoginCount).toBe(2);
    const ok = await b
      .post('/admin/auth/reauth', { password: PASSWORD, code: nextCode(admin) })
      .expect(200);
    expect(Date.parse(ok.body.reauthUntil)).toBe(nowMs + 5 * 60_000);
    expect((await adminRow(admin.id)).failedLoginCount).toBe(0);
    await b.post('/admin/auth/recovery-codes').expect(200);
    nowMs += 5 * 60_000 + 1;
    expect(errorOf(await b.post('/admin/auth/recovery-codes'))).toEqual({
      status: 403,
      code: 'REAUTH_REQUIRED',
    });
  });

  it('the same TOTP code ×10 in parallel (10 login sessions): exactly one succeeds', async () => {
    const admin = await makeAdmin('editor');
    const browsers = await Promise.all(Array.from({ length: 10 }, () => browser(app)));
    for (const b of browsers) await login(b, admin).expect(200);
    const code = nextCode(admin);
    const results = await Promise.all(
      browsers.map((b) => b.post('/admin/auth/totp/verify', { code })),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.filter((r) => r.status !== 200).every((r) => r.body.code !== undefined)).toBe(
      true,
    );
  });

  it('recovery code: works once (own audit event); the same code ×10 in parallel → one success', async () => {
    const admin = await makeAdmin('admin', { enrolled: false });
    const b = await browser(app);
    await login(b, admin).expect(200);
    const { secret } = (await b.post('/admin/auth/totp/enroll/start').expect(200)).body as {
      secret: string;
    };
    nowMs += 30_000;
    const codes = (
      await b
        .post('/admin/auth/totp/enroll/confirm', { code: totpCode(secret, new Date(nowMs)) })
        .expect(200)
    ).body.recoveryCodes as string[];

    const first = await browser(app);
    await login(first, admin).expect(200);
    await first
      .post('/admin/auth/totp/verify', { recoveryCode: codes[0]!.toLowerCase() })
      .expect(200);
    const again = await browser(app);
    await login(again, admin).expect(200);
    await again.post('/admin/auth/totp/verify', { recoveryCode: codes[0] }).expect(400);
    const event = await prisma.auditLog.findFirstOrThrow({
      where: { entityId: admin.id, action: 'admin.login_recovery_code' },
    });
    expect(event.after).toMatchObject({ remainingRecoveryCodes: 9 });

    // Fresh admin state for the race (the failed reuse above counted once).
    await prisma.adminUser.update({ where: { id: admin.id }, data: { failedLoginCount: 0 } });
    const racers = await Promise.all(Array.from({ length: 10 }, () => browser(app)));
    for (const r of racers) await login(r, admin).expect(200);
    const results = await Promise.all(
      racers.map((r) => r.post('/admin/auth/totp/verify', { recoveryCode: codes[1] })),
    );
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(
      await prisma.adminRecoveryCode.count({
        where: { adminUserId: admin.id, usedAt: { not: null } },
      }),
    ).toBe(2);
  });
});

/* ─── Admin users, LAST_ADMIN ─────────────────────────────────────────── */

describe('admin users', () => {
  it('create: temporary password shown once, must change at login; audit has no secrets', async () => {
    const boss = await makeAdmin('admin');
    const b = await fullLogin(boss);
    const created = await b
      .post('/admin/admin-users', {
        email: 'new.editor@shop.test',
        name: 'New Editor',
        role: 'editor',
      })
      .expect(201);
    const temp = created.body.temporaryPassword as string;
    expect(created.body.admin).toMatchObject({
      role: 'editor',
      mustChangePassword: true,
      twoFactorEnabled: false,
    });
    expect(
      (
        await b.post('/admin/admin-users', {
          email: 'new.editor@shop.test',
          name: 'Other Name',
          role: 'editor',
        })
      ).body.code,
    ).toBe('EMAIL_TAKEN');
    const fresh = await browser(app);
    expect((await login(fresh, { email: 'new.editor@shop.test' }, temp).expect(200)).body).toEqual({
      stage: 'enroll',
    });
    const rows = await auditOf(created.body.admin.id);
    expect(JSON.stringify(rows)).not.toContain(temp);
  });

  it('nobody changes their own role or disables themselves; the last admin cannot be disabled', async () => {
    await prisma.adminUser.updateMany({
      where: { role: { code: 'admin' } },
      data: { isActive: false },
    });
    const only = await makeAdmin('admin');
    const manager = await makeAdmin('manager');
    const b = await fullLogin(only);
    expect(errorOf(await b.patch(`/admin/admin-users/${only.id}`, { role: 'manager' }))).toEqual({
      status: 403,
      code: 'FORBIDDEN',
    });
    expect(errorOf(await b.post(`/admin/admin-users/${only.id}/disable`))).toEqual({
      status: 403,
      code: 'FORBIDDEN',
    });
    await b.post(`/admin/admin-users/${manager.id}/disable`).expect(200);
    expect((await adminRow(only.id)).isActive).toBe(true);
  });

  it('two last admins demote (or disable) each other at the same time: exactly one succeeds', async () => {
    const outcomes: string[] = [];
    for (const action of ['demote', 'disable'] as const) {
      await prisma.adminUser.updateMany({
        where: { role: { code: 'admin' } },
        data: { isActive: false },
      });
      const x = await makeAdmin('admin');
      const y = await makeAdmin('admin');
      const xb = await fullLogin(x);
      const yb = await fullLogin(y);
      const act = (b: Browser, target: TestAdmin) =>
        action === 'demote'
          ? b.patch(`/admin/admin-users/${target.id}`, { role: 'manager' })
          : b.post(`/admin/admin-users/${target.id}/disable`);
      const [a, c] = await Promise.all([act(xb, y), act(yb, x)]);
      const statuses = [a, c].map((r) =>
        `${r.status} ${r.status === 200 ? '' : r.body.code}`.trim(),
      );
      expect(statuses.filter((s) => s === '200')).toHaveLength(1);
      expect(statuses.find((s) => s !== '200')).toMatch(
        /^(409 LAST_ADMIN|403 FORBIDDEN|401 UNAUTHENTICATED)$/,
      );
      expect(
        await prisma.adminUser.count({ where: { isActive: true, role: { code: 'admin' } } }),
      ).toBe(1);
      outcomes.push(`${action}: ${statuses.join(' / ')}`);
    }
    if (process.env.ORDERS_REPORT)
      process.stdout.write(`[admin] last-admin race: ${JSON.stringify(outcomes)}\n`);
  });

  it('LAST_ADMIN holds on its own: with the actor re-check bypassed, the lock + count still leave one', async () => {
    // Through the API the loser of the race above is refused by the actor re-check (it just lost
    // the Admin role). This proves the second line: the locked count alone keeps one admin.
    const service: { assertActor: () => Promise<void> } = Object(app.get(AdminUsersService));
    const spy = vi.spyOn(service, 'assertActor').mockResolvedValue(undefined);
    try {
      await prisma.adminUser.updateMany({
        where: { role: { code: 'admin' } },
        data: { isActive: false },
      });
      const x = await makeAdmin('admin');
      const y = await makeAdmin('admin');
      const xb = await fullLogin(x);
      const yb = await fullLogin(y);
      const results = await Promise.all([
        xb.patch(`/admin/admin-users/${y.id}`, { role: 'manager' }),
        yb.patch(`/admin/admin-users/${x.id}`, { role: 'manager' }),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(results.find((r) => r.status === 409)!.body.code).toBe('LAST_ADMIN');
      expect(
        await prisma.adminUser.count({ where: { isActive: true, role: { code: 'admin' } } }),
      ).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('reset another admin’s 2FA: their sessions end, enroll again at next login', async () => {
    const boss = await makeAdmin('admin');
    const other = await makeAdmin('editor');
    const bossB = await fullLogin(boss);
    const otherB = await fullLogin(other);
    await bossB.post(`/admin/admin-users/${other.id}/reset-2fa`).expect(200);
    expect((await otherB.get('/admin/auth/sessions')).status).toBe(401);
    expect((await login(await browser(app), other).expect(200)).body).toEqual({ stage: 'enroll' });
    expect(await prisma.adminRecoveryCode.count({ where: { adminUserId: other.id } })).toBe(0);
  });
});

/* ─── RBAC: default deny + role × route matrix ─────────────────────────── */

interface AdminRoute {
  method: string;
  path: string;
  access: AdminAccess | undefined;
  reauth: boolean;
}

const METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'ALL', 'OPTIONS', 'HEAD'];

function adminRoutes(): AdminRoute[] {
  const routes: AdminRoute[] = [];
  for (const module of app.get(ModulesContainer).values()) {
    for (const wrapper of module.controllers.values()) {
      const controller = wrapper.metatype as (new () => object) | null;
      if (!controller || !isAdminController(controller)) continue;
      const base = Reflect.getMetadata('path', controller) as string;
      const proto = controller.prototype as Record<string, unknown>;
      for (const name of Object.getOwnPropertyNames(proto)) {
        const handler = proto[name];
        if (name === 'constructor' || typeof handler !== 'function') continue;
        const path = Reflect.getMetadata('path', handler) as string | undefined;
        const method = Reflect.getMetadata('method', handler) as number | undefined;
        if (path === undefined || method === undefined) continue;
        routes.push({
          method: METHODS[method]!,
          path: `/${base}/${path}`.replace(/\/+/g, '/').replace(/\/$/, ''),
          access:
            (Reflect.getMetadata(ADMIN_ACCESS_KEY, handler) as AdminAccess | undefined) ??
            (Reflect.getMetadata(ADMIN_ACCESS_KEY, controller) as AdminAccess | undefined),
          reauth: Boolean(Reflect.getMetadata(ADMIN_REAUTH_KEY, handler)),
        });
      }
    }
  }
  return routes;
}

describe('RBAC', () => {
  it('DEFAULT DENY: every admin route declares its access rule', () => {
    const routes = adminRoutes();
    expect(routes.length).toBeGreaterThan(15);
    expect(routes.filter((r) => !r.access).map((r) => `${r.method} ${r.path}`)).toEqual([]);
  });

  it('role × route matrix: each permission route is open exactly to the roles that grant it', async () => {
    const roles: AdminRoleCode[] = ['admin', 'manager', 'order_handler', 'editor'];
    const browsers = new Map<AdminRoleCode, Browser>();
    for (const role of roles) browsers.set(role, await fullLogin(await makeAdmin(role)));
    const routes = adminRoutes().filter((r) => r.access?.kind === 'permission');
    const table: string[] = [];
    for (const route of routes) {
      const permission = (route.access as { permission: string }).permission;
      const path = route.path.replace(/:id/g, '01900000-0000-7000-8000-00000000dead');
      for (const role of roles) {
        const b = browsers.get(role)!;
        const method = route.method.toLowerCase() as 'get' | 'post' | 'patch' | 'put' | 'delete';
        const res =
          method === 'get'
            ? await b.get(path)
            : await b[method === 'delete' ? 'del' : method](path, {});
        const allowed = (ROLES[role].permissions as readonly string[]).includes(permission);
        const denied = res.status === 403 && res.body.code === 'FORBIDDEN';
        expect({ route: `${route.method} ${route.path}`, role, denied }).toEqual({
          route: `${route.method} ${route.path}`,
          role,
          denied: !allowed,
        });
        table.push(`${route.method} ${route.path} ${role}: ${res.status}`);
      }
    }
    expect(table.length).toBe(routes.length * roles.length);
  });
});

/* ─── Audit log ────────────────────────────────────────────────────────── */

describe('audit log', () => {
  it('a failing audit write rolls the change back (same transaction)', async () => {
    const boss = await makeAdmin('admin');
    const target = await makeAdmin('editor');
    const b = await fullLogin(boss);
    const spy = vi
      .spyOn(app.get(AuditService), 'record')
      .mockRejectedValueOnce(new Error('audit down'));
    expect((await b.post(`/admin/admin-users/${target.id}/disable`)).status).toBe(500);
    spy.mockRestore();
    expect((await adminRow(target.id)).isActive).toBe(true);
  });

  it('rows carry who, what, when, IP and the changed fields; append-only', async () => {
    const boss = await makeAdmin('admin');
    const target = await makeAdmin('editor');
    const b = await fullLogin(boss);
    await b
      .patch(`/admin/admin-users/${target.id}`, { role: 'manager', name: 'Renamed' })
      .expect(200);
    const [row] = (await auditOf(target.id)).filter((r) => r.action === 'admin_user.updated');
    expect(row).toMatchObject({
      adminUserId: boss.id,
      actorType: 'admin',
      entityType: 'admin_user',
      before: { role: 'editor', name: expect.any(String) },
      after: { role: 'manager', name: 'Renamed' },
    });
    expect(row!.ip).toBeTruthy();
    expect(row!.requestId).toBeTruthy();
    const page = (await b.get(`/admin/audit-logs?entityId=${target.id}`).expect(200)).body;
    expect(page.items[0]).toMatchObject({ action: 'admin_user.updated', admin: { id: boss.id } });
    await expect(prisma.auditLog.updateMany({ data: { action: 'x' } })).rejects.toThrow(
      /append-only/,
    );
    await expect(prisma.auditLog.deleteMany({})).rejects.toThrow(/append-only/);
  });

  it('no password, hash, TOTP secret, recovery code or token anywhere in the audit log', async () => {
    const rows = await prisma.auditLog.findMany();
    const text = JSON.stringify(rows);
    expect(rows.length).toBeGreaterThan(20);
    for (const forbidden of [
      PASSWORD,
      'A-New-Strong-Pass-1',
      '$argon2',
      'passwordHash',
      'totpSecret',
      'codeHash',
      'tokenHash',
      'otpauth',
    ]) {
      expect(text).not.toContain(forbidden);
    }
    const sessions = await prisma.adminSession.findMany({ select: { tokenHash: true } });
    for (const s of sessions) expect(text).not.toContain(s.tokenHash);
  });
});

/* ─── CLI ──────────────────────────────────────────────────────────────── */

describe('admin CLI', () => {
  it('creates the first admin (audited as system), refuses weak passwords and duplicates', async () => {
    await expect(
      createAdmin(prisma, {
        email: 'owner@shop.test',
        name: 'Owner',
        role: 'admin',
        password: 'short',
        temporary: false,
      }),
    ).rejects.toThrow(/at least 12/);
    await expect(
      createAdmin(prisma, {
        email: 'owner@shop.test',
        name: 'Owner',
        role: 'admin',
        password: 'password-1234',
        temporary: false,
      }),
    ).rejects.toThrow(/too common/);
    const owner = await createAdmin(prisma, {
      email: 'owner@shop.test',
      name: 'Owner',
      role: 'admin',
      password: PASSWORD,
      temporary: false,
    });
    await expect(
      createAdmin(prisma, {
        email: 'OWNER@shop.test',
        name: 'Owner',
        role: 'admin',
        password: PASSWORD,
        temporary: false,
      }),
    ).rejects.toThrow(/already exists/);
    const [audit] = await auditOf(owner.id);
    expect(audit).toMatchObject({
      actorType: 'system',
      adminUserId: null,
      action: 'admin_user.created',
    });
    const b = await browser(app);
    expect((await login(b, { email: 'owner@shop.test' }).expect(200)).body).toEqual({
      stage: 'enroll',
    });

    await b.post('/admin/auth/totp/enroll/start').expect(200);
    await resetAdminTwoFactor(prisma, 'owner@shop.test');
    expect((await b.get('/admin/auth/session')).text).toBe('null');
  });
});
