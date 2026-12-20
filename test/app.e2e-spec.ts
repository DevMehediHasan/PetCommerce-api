import { Body, Controller, Module, Post } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { API_PREFIX, createApp } from '../src/bootstrap.js';
import { TEST_ORIGIN, testEnv } from './helpers/test-env.js';

const probeSchema = z.object({ phone: z.string().regex(/^01\d{9}$/), qty: z.number().int() });

@Controller('test-probe')
class ProbeController {
  @Post()
  echo(@Body({ schema: probeSchema }) body: z.infer<typeof probeSchema>) {
    return body;
  }
}

@Module({ controllers: [ProbeController] })
class ProbeModule {}

/** Cookie + header pair that passes the CSRF guard. */
async function csrfPair(app: NestExpressApplication) {
  const response = await request(app.getHttpServer()).get(`/${API_PREFIX}/csrf`).expect(200);
  const token = (response.body as { token: string }).token;
  return { cookie: `ps_csrf=${token}`, token };
}

describe('App baseline (no database / Redis available)', () => {
  let app: NestExpressApplication;

  beforeAll(async () => {
    // Unreachable services: the app must still boot, and fail requests gracefully.
    const env = testEnv({
      DATABASE_URL: 'postgresql://nobody:nothing@127.0.0.1:1/none',
      REDIS_URL: 'redis://127.0.0.1:1',
    });
    app = await createApp(env, { extraModules: [ProbeModule] });
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('GET /health is up without dependencies', async () => {
    const response = await request(app.getHttpServer()).get('/health').expect(200);
    expect(response.body).toEqual({ status: 'ok' });
    expect(response.headers['x-request-id']).toBeTruthy();
    expect(response.headers['x-powered-by']).toBeUndefined();
  });

  it('health is not served under /api/v1 (the reverse proxy forwards only /api/v1)', async () => {
    await request(app.getHttpServer()).get(`/${API_PREFIX}/health`).expect(404);
    await request(app.getHttpServer()).get(`/${API_PREFIX}/health/ready`).expect(404);
  });

  it('GET /health/ready reports the dependencies as down with 503', async () => {
    const response = await request(app.getHttpServer()).get('/health/ready').expect(503);
    expect(response.body).toEqual({
      code: 'SERVICE_UNAVAILABLE',
      message: 'Service not ready.',
      details: { checks: { database: 'down', redis: 'down' } },
    });
  });

  it('unknown routes answer 404 in the frontend error shape', async () => {
    const response = await request(app.getHttpServer()).get(`/${API_PREFIX}/nope`).expect(404);
    expect(response.body).toMatchObject({ code: 'NOT_FOUND', message: 'Not found.' });
  });

  it('issues the CSRF cookie (readable, SameSite=Lax)', async () => {
    const response = await request(app.getHttpServer()).get(`/${API_PREFIX}/csrf`).expect(200);
    const cookies = ([] as string[]).concat(response.headers['set-cookie'] ?? []);
    const csrf = cookies.find((c) => c.startsWith('ps_csrf='));
    expect(csrf).toBeDefined();
    expect(csrf).toMatch(/SameSite=Lax/i);
    expect(csrf).not.toMatch(/HttpOnly/i);
    expect(csrf).toContain(`ps_csrf=${(response.body as { token: string }).token}`);
  });

  it('rejects a mutating request without CSRF token', async () => {
    const response = await request(app.getHttpServer())
      .post(`/${API_PREFIX}/test-probe`)
      .set('Origin', TEST_ORIGIN)
      .send({ phone: '01712345678', qty: 1 })
      .expect(403);
    expect(response.body.code).toBe('CSRF_FAILED');
  });

  it('rejects a foreign Origin even with a valid token', async () => {
    const { cookie, token } = await csrfPair(app);
    const response = await request(app.getHttpServer())
      .post(`/${API_PREFIX}/test-probe`)
      .set('Origin', 'https://evil.test')
      .set('Cookie', cookie)
      .set('X-CSRF-Token', token)
      .send({ phone: '01712345678', qty: 1 })
      .expect(403);
    expect(response.body.code).toBe('CSRF_FAILED');
  });

  it('accepts a valid request and validates the body with zod (422 + fieldErrors)', async () => {
    const { cookie, token } = await csrfPair(app);
    const post = () =>
      request(app.getHttpServer())
        .post(`/${API_PREFIX}/test-probe`)
        .set('Origin', TEST_ORIGIN)
        .set('Cookie', cookie)
        .set('X-CSRF-Token', token);

    await post()
      .send({ phone: '01712345678', qty: 2 })
      .expect(201, { phone: '01712345678', qty: 2 });

    const invalid = await post().send({ phone: '123', qty: 'x' }).expect(422);
    expect(invalid.body.code).toBe('VALIDATION_FAILED');
    expect(Object.keys(invalid.body.details.fieldErrors).sort()).toEqual(['phone', 'qty']);
  });

  it('maps malformed JSON to 400 and oversized bodies to 413', async () => {
    const { cookie, token } = await csrfPair(app);
    const malformed = await request(app.getHttpServer())
      .post(`/${API_PREFIX}/test-probe`)
      .set('Origin', TEST_ORIGIN)
      .set('Cookie', cookie)
      .set('X-CSRF-Token', token)
      .set('Content-Type', 'application/json')
      .send('{"phone":')
      .expect(400);
    expect(malformed.body.code).toBe('BAD_REQUEST');

    const huge = await request(app.getHttpServer())
      .post(`/${API_PREFIX}/test-probe`)
      .set('Origin', TEST_ORIGIN)
      .set('Cookie', cookie)
      .set('X-CSRF-Token', token)
      .send({ phone: 'x'.repeat(200_000), qty: 1 })
      .expect(413);
    expect(huge.body.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('allows CORS only for the frontend origin', async () => {
    const allowed = await request(app.getHttpServer())
      .options(`/${API_PREFIX}/test-probe`)
      .set('Origin', TEST_ORIGIN)
      .set('Access-Control-Request-Method', 'POST');
    expect(allowed.headers['access-control-allow-origin']).toBe(TEST_ORIGIN);
    expect(allowed.headers['access-control-allow-credentials']).toBe('true');

    const denied = await request(app.getHttpServer())
      .options(`/${API_PREFIX}/test-probe`)
      .set('Origin', 'https://evil.test')
      .set('Access-Control-Request-Method', 'POST');
    // The allowed origin is fixed, so the browser rejects any other requesting origin.
    expect(denied.headers['access-control-allow-origin']).not.toBe('https://evil.test');
  });
});
