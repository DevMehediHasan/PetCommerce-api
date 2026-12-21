import type { NestExpressApplication } from '@nestjs/platform-express';
import { Redis } from 'ioredis';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { seedDemo } from '../prisma/seed/demo.js';
import { API_PREFIX, createApp } from '../src/bootstrap.js';
import type { Env } from '../src/core/config/env.js';
import type { PrismaClient } from '../src/generated/prisma/client.js';
import { createTestPrisma, truncateAll } from './helpers/db.js';
import { TEST_ORIGIN, TEST_OTP_CODE, testEnv } from './helpers/test-env.js';

const DAY = 86_400_000;
let nowMs = Date.parse('2026-12-21T06:00:00.000Z');
const clock = { now: () => new Date(nowMs) };

let prisma: PrismaClient;
let app: NestExpressApplication;
const env = testEnv({ RATE_LIMIT_GLOBAL_PER_MINUTE: '10000' });

let phoneCounter = 0;
/** A fresh valid BD number per call (OTP limits are per phone). */
const newPhone = () => `0171${String(++phoneCounter).padStart(7, '0')}`;

async function flushRedis(target: Env = env) {
  const redis = new Redis(target.REDIS_URL);
  await redis.flushdb();
  await redis.quit();
}

type Agent = ReturnType<typeof request.agent>;

/** A browser: cookie jar + CSRF header + Origin on every mutating request. */
async function browser(target: NestExpressApplication = app) {
  const agent: Agent = request.agent(target.getHttpServer());
  const csrf = (await agent.get(`/${API_PREFIX}/csrf`).expect(200)).body as { token: string };
  const send = (method: 'post' | 'put' | 'patch' | 'delete', path: string, body?: object) =>
    agent[method](`/${API_PREFIX}${path}`)
      .set('Origin', TEST_ORIGIN)
      .set('X-CSRF-Token', csrf.token)
      .send(body);
  return {
    agent,
    get: (path: string) => agent.get(`/${API_PREFIX}${path}`),
    post: (path: string, body?: object) => send('post', path, body),
    put: (path: string, body?: object) => send('put', path, body),
    patch: (path: string, body?: object) => send('patch', path, body),
    /** The ps_session cookie value currently in the jar. */
    sessionToken: () => {
      const cookies = agent.jar.getCookies({
        domain: '127.0.0.1',
        path: '/',
        secure: false,
        script: false,
      });
      return cookies.find((c) => c.name === 'ps_session')?.value;
    },
  };
}
type Browser = Awaited<ReturnType<typeof browser>>;

async function verifiedToken(b: Browser, phone: string, purpose: string): Promise<string> {
  await b.post('/otp/request', { phone, purpose }).expect(200);
  const verified = await b.post('/otp/verify', { phone, purpose, code: TEST_OTP_CODE }).expect(200);
  return (verified.body as { verificationToken: string }).verificationToken;
}

async function registered(extra: { email?: string; password?: string } = {}) {
  const b = await browser();
  const phone = newPhone();
  const phoneVerificationToken = await verifiedToken(b, phone, 'register');
  const response = await b
    .post('/auth/register', { name: 'Test Customer', phone, phoneVerificationToken, ...extra })
    .expect(201);
  return { b, phone, session: response.body as { user: { id: string }; expiresAt: string } };
}

beforeAll(async () => {
  prisma = createTestPrisma();
  await truncateAll(prisma);
  await seedDemo(prisma);
  await flushRedis();
  app = await createApp(env, { clock });
  await app.init();
}, 120_000);

afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});

describe('OTP', () => {
  it('request → verify returns a single-use, purpose- and phone-bound token', async () => {
    const b = await browser();
    const phone = newPhone();
    const sent = await b
      .post('/otp/request', { phone: `+88${phone}`, purpose: 'login' })
      .expect(200);
    expect(sent.body).toEqual({
      phone,
      expiresAt: new Date(nowMs + 5 * 60_000).toISOString(),
      resendAfterSeconds: 60,
      maxAttempts: 5,
    });
    const token = await (async () => {
      const r = await b.post('/otp/verify', { phone, purpose: 'login', code: TEST_OTP_CODE });
      return (r.body as { verificationToken: string }).verificationToken;
    })();
    expect(token).toMatch(/^pv_/);
    // Wrong purpose / wrong phone / reuse: 403 PHONE_NOT_VERIFIED.
    const reg = await b
      .post('/auth/register', { name: 'X Y', phone, phoneVerificationToken: token })
      .expect(403);
    expect(reg.body.code).toBe('PHONE_NOT_VERIFIED');
    await b
      .post('/auth/login/otp', { phone: newPhone(), phoneVerificationToken: token })
      .expect(403);
  });

  it('wrong codes: OTP_INVALID with attempts left, then OTP_TOO_MANY_ATTEMPTS', async () => {
    const b = await browser();
    const phone = newPhone();
    await b.post('/otp/request', { phone, purpose: 'checkout' }).expect(200);
    const first = await b.post('/otp/verify', { phone, purpose: 'checkout', code: '000000' });
    expect(first.status).toBe(422);
    expect(first.body).toEqual({
      code: 'OTP_INVALID',
      message: 'Incorrect code. 4 attempts left.',
      details: { attemptsRemaining: 4 },
    });
    for (let i = 0; i < 3; i++) {
      await b.post('/otp/verify', { phone, purpose: 'checkout', code: '000000' }).expect(422);
    }
    const fifth = await b.post('/otp/verify', { phone, purpose: 'checkout', code: '000000' });
    expect(fifth.status).toBe(429);
    expect(fifth.body.code).toBe('OTP_TOO_MANY_ATTEMPTS');
    // Even the right code is refused now.
    const right = await b.post('/otp/verify', { phone, purpose: 'checkout', code: TEST_OTP_CODE });
    expect(right.body.code).toBe('OTP_TOO_MANY_ATTEMPTS');
  });

  it('parallel wrong guesses never exceed the attempt limit', async () => {
    const b = await browser();
    const phone = newPhone();
    await b.post('/otp/request', { phone, purpose: 'checkout' }).expect(200);
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        b.post('/otp/verify', { phone, purpose: 'checkout', code: '999999' }),
      ),
    );
    expect(results.filter((r) => r.status === 422).length).toBeLessThanOrEqual(4);
    const right = await b.post('/otp/verify', { phone, purpose: 'checkout', code: TEST_OTP_CODE });
    expect(right.status).toBe(429);
  });

  it('not requested, expired, resend wait, hourly cap', async () => {
    const b = await browser();
    const phone = newPhone();
    const none = await b.post('/otp/verify', { phone, purpose: 'login', code: TEST_OTP_CODE });
    expect([none.status, none.body.code]).toEqual([400, 'OTP_NOT_REQUESTED']);

    await b.post('/otp/request', { phone, purpose: 'login' }).expect(200);
    const soon = await b.post('/otp/request', { phone, purpose: 'login' }).expect(429);
    expect(soon.body.code).toBe('OTP_RESEND_TOO_SOON');
    expect(soon.body.details.retryAfterSeconds).toBe(60);

    nowMs += 5 * 60_000 + 1;
    const expired = await b.post('/otp/verify', { phone, purpose: 'login', code: TEST_OTP_CODE });
    expect([expired.status, expired.body.code]).toEqual([410, 'OTP_EXPIRED']);

    // 5 codes per phone + purpose per hour (one already sent).
    for (let i = 0; i < 4; i++) {
      nowMs += 61_000;
      await b.post('/otp/request', { phone, purpose: 'login' }).expect(200);
    }
    nowMs += 61_000;
    const capped = await b.post('/otp/request', { phone, purpose: 'login' }).expect(429);
    expect(capped.body.code).toBe('OTP_TOO_MANY_REQUESTS');
    // Another purpose for the same phone has its own counters.
    await b.post('/otp/request', { phone, purpose: 'register' }).expect(200);
  });

  it('validates phone and purpose (422)', async () => {
    const b = await browser();
    const bad = await b.post('/otp/request', { phone: '12345', purpose: 'login' }).expect(422);
    expect(bad.body.details.fieldErrors.phone).toBeDefined();
    const purpose = await b.post('/otp/request', { phone: newPhone(), purpose: 'x' }).expect(422);
    expect(purpose.body.details.fieldErrors.purpose).toBeDefined();
  });
});

describe('register, session, logout', () => {
  it('register sets an httpOnly session cookie; /auth/session returns it; logout clears it', async () => {
    const b = await browser();
    expect((await b.get('/auth/session').expect(200)).body).toBeNull();

    const phone = newPhone();
    const phoneVerificationToken = await verifiedToken(b, phone, 'register');
    const response = await b
      .post('/auth/register', {
        name: '  Rahim Uddin ',
        phone,
        phoneVerificationToken,
        email: 'Rahim@Example.test',
        password: 'correct horse',
      })
      .expect(201);
    const cookie = String(response.headers['set-cookie']);
    expect(cookie).toMatch(/ps_session=[A-Za-z0-9_-]{43};/);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Lax/);
    expect(response.body.user).toMatchObject({
      name: 'Rahim Uddin',
      phone,
      email: 'rahim@example.test',
      role: 'customer',
      phoneVerified: true,
      hasPassword: true,
    });
    expect(response.body.expiresAt).toBe(new Date(nowMs + 7 * DAY).toISOString());
    expect(JSON.stringify(response.body)).not.toMatch(/password_?hash/i);

    const session = await b.get('/auth/session').expect(200);
    expect(session.headers['cache-control']).toBe('no-store');
    expect(session.body.user.id).toBe(response.body.user.id);

    await b.post('/auth/logout').expect(204);
    expect((await b.get('/auth/session').expect(200)).body).toBeNull();
  });

  it('PHONE_TAKEN / EMAIL_TAKEN; the token survives a fixable EMAIL_TAKEN', async () => {
    const { phone } = await registered({ email: 'taken@example.test' });
    const b = await browser();
    // Existing phone: proven first, then refused.
    const again = await verifiedToken(b, phone, 'register');
    const taken = await b
      .post('/auth/register', { name: 'Someone', phone, phoneVerificationToken: again })
      .expect(409);
    expect(taken.body.code).toBe('PHONE_TAKEN');

    const fresh = newPhone();
    const token = await verifiedToken(b, fresh, 'register');
    const email = await b
      .post('/auth/register', {
        name: 'Someone',
        phone: fresh,
        phoneVerificationToken: token,
        email: 'TAKEN@example.test',
      })
      .expect(409);
    expect(email.body).toMatchObject({
      code: 'EMAIL_TAKEN',
      details: { fieldErrors: { email: ['Already in use'] } },
    });
    await b
      .post('/auth/register', { name: 'Someone', phone: fresh, phoneVerificationToken: token })
      .expect(201);
  });

  it('claims guest orders placed with the phone', async () => {
    const phone = newPhone();
    const order = await prisma.order.findFirstOrThrow();
    await prisma.order.update({ where: { id: order.id }, data: { userId: null, phone } });
    const b = await browser();
    const token = await verifiedToken(b, phone, 'register');
    const response = await b
      .post('/auth/register', { name: 'Guest Buyer', phone, phoneVerificationToken: token })
      .expect(201);
    const claimed = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(claimed.userId).toBe(response.body.user.id);
  });

  it('OTP login: ACCOUNT_NOT_FOUND for a new phone; a new session per login (no fixation)', async () => {
    const b = await browser();
    const unknown = newPhone();
    const token = await verifiedToken(b, unknown, 'login');
    const missing = await b
      .post('/auth/login/otp', { phone: unknown, phoneVerificationToken: token })
      .expect(404);
    expect(missing.body.code).toBe('ACCOUNT_NOT_FOUND');

    const { b: user, phone } = await registered();
    const before = user.sessionToken();
    const login = await verifiedToken(user, phone, 'login');
    await user.post('/auth/login/otp', { phone, phoneVerificationToken: login }).expect(200);
    const after = user.sessionToken();
    expect(after).toBeDefined();
    expect(after).not.toBe(before);
    // The session the request came with is revoked.
    const old = await request(app.getHttpServer())
      .get(`/${API_PREFIX}/auth/session`)
      .set('Cookie', `ps_session=${before}`)
      .expect(200);
    expect(old.body).toBeNull();
    expect(String(old.headers['set-cookie'])).toMatch(/ps_session=;/);
  });

  it('sessions slide (7 days idle) up to 30 days absolute', async () => {
    const { b } = await registered();
    const start = nowMs;
    nowMs += 4 * DAY; // < 3.5 days left → extended, cookie re-sent
    const extended = await b.get('/auth/session').expect(200);
    expect(extended.body.expiresAt).toBe(new Date(nowMs + 7 * DAY).toISOString());
    expect(String(extended.headers['set-cookie'])).toMatch(/ps_session=/);

    for (let i = 0; i < 6; i++) {
      nowMs += 4 * DAY;
      await b.get('/auth/session').expect(200);
    }
    // Capped at login + 30 days.
    const capped = await b.get('/auth/session').expect(200);
    expect(capped.body.expiresAt).toBe(new Date(start + 30 * DAY).toISOString());
    nowMs = start + 30 * DAY + 1;
    expect((await b.get('/auth/session').expect(200)).body).toBeNull();

    const { b: idle } = await registered();
    nowMs += 7 * DAY + 1;
    expect((await idle.get('/auth/session').expect(200)).body).toBeNull();
  });
});

describe('password login', () => {
  const email = 'pass@example.test';
  const password = 'a long password';

  beforeEach(async () => {
    await flushRedis();
  });

  it('needs a captcha token every time (CAPTCHA_REQUIRED)', async () => {
    const b = await browser();
    const response = await b.post('/auth/login/password', { email, password }).expect(400);
    expect(response.body).toEqual({
      code: 'CAPTCHA_REQUIRED',
      message: 'Please complete the human verification.',
    });
  });

  it('one answer for unknown email and wrong password; locks after 5 failures', async () => {
    await registered({ email, password });
    const b = await browser();
    const unknown = await b
      .post('/auth/login/password', { email: 'nobody@example.test', password, captchaToken: 't' })
      .expect(401);
    const wrong = await b
      .post('/auth/login/password', { email, password: 'wrong', captchaToken: 't' })
      .expect(401);
    expect(unknown.body).toEqual(wrong.body);
    expect(wrong.body).toEqual({
      code: 'INVALID_CREDENTIALS',
      message: 'Email or password is incorrect.',
    });
    for (let i = 0; i < 4; i++) {
      await b
        .post('/auth/login/password', { email, password: 'wrong', captchaToken: 't' })
        .expect(401);
    }
    const locked = await b
      .post('/auth/login/password', { email: 'PASS@example.test', password, captchaToken: 't' })
      .expect(429);
    expect(locked.body).toEqual({
      code: 'TOO_MANY_LOGIN_ATTEMPTS',
      message: 'Too many failed attempts. Try again in 15 minutes or log in with your phone.',
    });
  });

  it('logs in; a blocked account is told only with the right password', async () => {
    const { session } = await registered({ email: 'blocked@example.test', password });
    const b = await browser();
    const ok = await b
      .post('/auth/login/password', { email: 'blocked@example.test', password, captchaToken: 't' })
      .expect(200);
    expect(ok.body.user.id).toBe(session.user.id);

    await prisma.user.update({ where: { id: session.user.id }, data: { status: 'blocked' } });
    const wrong = await b
      .post('/auth/login/password', {
        email: 'blocked@example.test',
        password: 'nope nope',
        captchaToken: 't',
      })
      .expect(401);
    expect(wrong.body.code).toBe('INVALID_CREDENTIALS');
    const disabled = await b
      .post('/auth/login/password', { email: 'blocked@example.test', password, captchaToken: 't' })
      .expect(403);
    expect(disabled.body.code).toBe('ACCOUNT_DISABLED');
  });
});

describe('/me', () => {
  it('401 UNAUTHENTICATED without a session; CSRF required', async () => {
    const b = await browser();
    const response = await b.patch('/me', { name: 'X Y', email: null }).expect(401);
    expect(response.body).toEqual({
      code: 'UNAUTHENTICATED',
      message: 'Your session has expired. Please log in again.',
    });
    const noCsrf = await request(app.getHttpServer())
      .post(`/${API_PREFIX}/auth/logout`)
      .set('Origin', TEST_ORIGIN)
      .expect(403);
    expect(noCsrf.body.code).toBe('CSRF_FAILED');
  });

  it('updates the profile; EMAIL_TAKEN for another account’s email', async () => {
    await registered({ email: 'owner@example.test' });
    const { b } = await registered();
    const updated = await b.patch('/me', { name: 'New Name', email: '' }).expect(200);
    expect(updated.body).toMatchObject({ name: 'New Name', email: null });
    // The session snapshot follows the change at once.
    expect((await b.get('/auth/session').expect(200)).body.user.name).toBe('New Name');
    const taken = await b
      .patch('/me', { name: 'New Name', email: 'owner@example.test' })
      .expect(409);
    expect(taken.body.code).toBe('EMAIL_TAKEN');
  });

  it('changes the phone (proven by OTP) and signs out other sessions', async () => {
    const { b, phone } = await registered();
    const other = await browser();
    const login = await verifiedToken(other, phone, 'login');
    await other.post('/auth/login/otp', { phone, phoneVerificationToken: login }).expect(200);

    const same = await b.put('/me/phone', { phone, phoneVerificationToken: 'pv_x' }).expect(409);
    expect(same.body.code).toBe('SAME_PHONE');
    const next = newPhone();
    await b.put('/me/phone', { phone: next, phoneVerificationToken: 'pv_unproven' }).expect(403);
    const token = await verifiedToken(b, next, 'phone_change');
    const changed = await b
      .put('/me/phone', { phone: next, phoneVerificationToken: token })
      .expect(200);
    expect(changed.body.phone).toBe(next);
    expect((await other.get('/auth/session').expect(200)).body).toBeNull();
    expect((await b.get('/auth/session').expect(200)).body.user.phone).toBe(next);
  });

  it('sets, then changes the password (current required); other sessions end', async () => {
    const { b, phone } = await registered();
    const set = await b.put('/me/password', { newPassword: 'first password' }).expect(200);
    expect(set.body.hasPassword).toBe(true);

    const other = await browser();
    const login = await verifiedToken(other, phone, 'login');
    await other.post('/auth/login/otp', { phone, phoneVerificationToken: login }).expect(200);

    const wrong = await b
      .put('/me/password', { currentPassword: 'nope', newPassword: 'second password' })
      .expect(403);
    expect(wrong.body).toMatchObject({
      code: 'WRONG_PASSWORD',
      details: { fieldErrors: { currentPassword: ['Incorrect password'] } },
    });
    await b
      .put('/me/password', { currentPassword: 'first password', newPassword: 'second password' })
      .expect(200);
    expect((await other.get('/auth/session').expect(200)).body).toBeNull();
    expect((await b.get('/auth/session').expect(200)).body).not.toBeNull();
  });
});

describe('contact', () => {
  beforeEach(async () => {
    await flushRedis();
  });

  const form = {
    name: 'Karim',
    phone: '01811111111',
    subject: 'order',
    message: 'Where is my order? It has been a week.',
  };

  it('captcha first, then validation; stores the message with a CS- ticket', async () => {
    const b = await browser();
    const noCaptcha = await b.post('/contact', { name: '' }).expect(400);
    expect(noCaptcha.body.code).toBe('CAPTCHA_REQUIRED');
    const invalid = await b.post('/contact', { captchaToken: 't', name: 'K' }).expect(422);
    expect(invalid.body.details.fieldErrors).toHaveProperty('phone');

    const sent = await b.post('/contact', { ...form, captchaToken: 't' }).expect(200);
    expect(sent.body.ticketId).toMatch(/^CS-[A-Z2-9]{6}$/);
    const stored = await prisma.contactMessage.findUniqueOrThrow({
      where: { ticketId: sent.body.ticketId },
    });
    expect(stored).toMatchObject({ subject: 'order', phone: '01811111111', userId: null });
    expect(stored.ipHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('CONTACT_RATE_LIMITED after 10 messages per IP in 10 minutes', async () => {
    const b = await browser();
    for (let i = 0; i < 10; i++)
      await b.post('/contact', { ...form, captchaToken: 't' }).expect(200);
    const limited = await b.post('/contact', { ...form, captchaToken: 't' }).expect(429);
    expect(limited.body.code).toBe('CONTACT_RATE_LIMITED');
    expect(limited.body.details.retryAfterSeconds).toBeGreaterThan(0);
  });
});

describe('abuse guards', () => {
  it('daily SMS cap → 503 SERVICE_UNAVAILABLE', async () => {
    const capped = testEnv({ RATE_LIMIT_GLOBAL_PER_MINUTE: '10000', SMS_DAILY_CAP: '2' });
    await flushRedis(capped);
    const limited = await createApp(capped, { clock });
    await limited.init();
    try {
      const b = await browser(limited);
      await b.post('/otp/request', { phone: newPhone(), purpose: 'login' }).expect(200);
      await b.post('/otp/request', { phone: newPhone(), purpose: 'login' }).expect(200);
      const third = await b
        .post('/otp/request', { phone: newPhone(), purpose: 'login' })
        .expect(503);
      expect(third.body.code).toBe('SERVICE_UNAVAILABLE');
    } finally {
      await limited.close();
    }
  });

  it('turnstile: OTP request needs a valid captcha token, and each token works once', async () => {
    const turnstile = testEnv({
      RATE_LIMIT_GLOBAL_PER_MINUTE: '10000',
      CAPTCHA_PROVIDER: 'turnstile',
      TURNSTILE_SECRET_KEY: 'test-secret',
    });
    // Fake siteverify: known tokens pass once (Turnstile tokens are single use).
    const fresh = new Set(['fresh-1', 'fresh-2']);
    const realFetch = globalThis.fetch;
    const isSiteverify = (input: string | URL | Request) =>
      (typeof input === 'string' ? input : 'href' in input ? input.href : input.url).includes(
        'challenges.cloudflare.com',
      );
    const siteverify = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (!isSiteverify(input)) return realFetch(input, init);
      const token = (init?.body as URLSearchParams).get('response')!;
      return new Response(JSON.stringify({ success: fresh.delete(token) }));
    });
    await flushRedis(turnstile);
    const guarded = await createApp(turnstile, { clock });
    await guarded.init();
    try {
      const b = await browser(guarded);
      const phone = newPhone();
      const missing = await b.post('/otp/request', { phone, purpose: 'login' }).expect(400);
      expect(missing.body).toMatchObject({
        code: 'CAPTCHA_REQUIRED',
        message: 'Please complete the human verification.',
      });
      const bogus = await b
        .post('/otp/request', { phone, purpose: 'login', captchaToken: 'forged' })
        .expect(400);
      expect(bogus.body).toMatchObject({
        code: 'CAPTCHA_REQUIRED',
        message: 'Verification failed, try again',
      });

      await b
        .post('/otp/request', { phone, purpose: 'login', captchaToken: 'fresh-1' })
        .expect(200);
      // Same token again (another number, so no resend wait is involved): rejected.
      const replay = await b
        .post('/otp/request', { phone: newPhone(), purpose: 'login', captchaToken: 'fresh-1' })
        .expect(400);
      expect(replay.body.code).toBe('CAPTCHA_REQUIRED');
      await b
        .post('/otp/request', { phone: newPhone(), purpose: 'login', captchaToken: 'fresh-2' })
        .expect(200);
      expect(siteverify.mock.calls.filter(([input]) => isSiteverify(input))).toHaveLength(4);
    } finally {
      siteverify.mockRestore();
      await guarded.close();
    }
  });

  it('Redis down: OTP and password login fail closed (503), existing sessions keep working', async () => {
    const { b } = await registered();
    const token = b.sessionToken()!;
    const down = await createApp(
      testEnv({ RATE_LIMIT_GLOBAL_PER_MINUTE: '10000', REDIS_URL: 'redis://127.0.0.1:1' }),
      { clock },
    );
    await down.init();
    try {
      const d = await browser(down);
      const otp = await d.post('/otp/request', { phone: newPhone(), purpose: 'login' }).expect(503);
      expect(otp.body.code).toBe('SERVICE_UNAVAILABLE');
      await d
        .post('/auth/login/password', {
          email: 'x@example.test',
          password: 'whatever',
          captchaToken: 't',
        })
        .expect(503);
      const session = await request(down.getHttpServer())
        .get(`/${API_PREFIX}/auth/session`)
        .set('Cookie', `ps_session=${token}`)
        .expect(200);
      expect(session.body?.user?.phone).toBeDefined();
    } finally {
      await down.close();
    }
  });
});
