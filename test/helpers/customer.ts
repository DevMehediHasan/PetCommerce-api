import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';

import { API_PREFIX } from '../../src/bootstrap.js';
import { TEST_ORIGIN, TEST_OTP_CODE } from './test-env.js';

type Agent = ReturnType<typeof request.agent>;

/** A browser: cookie jar + CSRF header + Origin on every mutating request. */
export async function browser(app: NestExpressApplication) {
  const agent: Agent = request.agent(app.getHttpServer());
  const csrf = (await agent.get(`/${API_PREFIX}/csrf`).expect(200)).body as { token: string };
  const send = (method: 'post' | 'put' | 'patch' | 'delete', path: string, body?: object) =>
    agent[method](`/${API_PREFIX}${path}`)
      .set('Origin', TEST_ORIGIN)
      .set('X-CSRF-Token', csrf.token)
      .send(body);
  return {
    agent,
    csrf: csrf.token,
    get: (path: string) => agent.get(`/${API_PREFIX}${path}`),
    post: (path: string, body?: object) => send('post', path, body),
    put: (path: string, body?: object) => send('put', path, body),
    patch: (path: string, body?: object) => send('patch', path, body),
    del: (path: string) => send('delete', path),
    /** multipart/form-data upload with the CSRF header. */
    upload: (path: string, field: string, file: Buffer, filename: string) =>
      agent
        .post(`/${API_PREFIX}${path}`)
        .set('Origin', TEST_ORIGIN)
        .set('X-CSRF-Token', csrf.token)
        .attach(field, file, filename),
  };
}
export type Browser = Awaited<ReturnType<typeof browser>>;

/** Registers a new customer (OTP_DEV_FIXED_CODE) and returns a logged-in browser. */
export async function newCustomer(
  app: NestExpressApplication,
  phone: string,
  name = 'Test Customer',
) {
  const b = await browser(app);
  await b.post('/otp/request', { phone, purpose: 'register' }).expect(200);
  const verified = await b
    .post('/otp/verify', { phone, purpose: 'register', code: TEST_OTP_CODE })
    .expect(200);
  const { verificationToken } = verified.body as { verificationToken: string };
  const session = await b
    .post('/auth/register', { name, phone, phoneVerificationToken: verificationToken })
    .expect(201);
  return { b, phone, userId: (session.body as { user: { id: string } }).user.id };
}

/** Logs in with email + password (captcha provider "none" accepts any token). */
export async function passwordLogin(app: NestExpressApplication, email: string, password: string) {
  const b = await browser(app);
  const session = await b
    .post('/auth/login/password', { email, password, captchaToken: 'test' })
    .expect(200);
  return { b, userId: (session.body as { user: { id: string } }).user.id };
}
