import { Controller, Get, Module, Req } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Request } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { API_PREFIX, createApp } from '../src/bootstrap.js';
import { InjectEnv } from '../src/core/config/config.module.js';
import type { Env } from '../src/core/config/env.js';
import { clientIp } from '../src/core/http/client-ip.js';
import { testEnv } from './helpers/test-env.js';

@Controller('test-ip')
class IpProbeController {
  constructor(@InjectEnv() private readonly env: Env) {}

  @Get()
  ip(@Req() req: Request) {
    return { ip: clientIp(req, this.env.TRUST_CLOUDFLARE) };
  }
}

@Module({ controllers: [IpProbeController] })
class IpProbeModule {}

const SPOOFED = '203.0.113.7';
const LOOPBACK = /^(::ffff:)?127\.0\.0\.1$|^::1$/;

/** Supertest connects from loopback, so TRUST_PROXY decides whether that peer is a proxy. */
async function bootApp(overrides: Record<string, string>) {
  const app = await createApp(
    testEnv({
      DATABASE_URL: 'postgresql://nobody:nothing@127.0.0.1:1/none',
      REDIS_URL: 'redis://127.0.0.1:1',
      ...overrides,
    }),
    { extraModules: [IpProbeModule] },
  );
  await app.init();
  return app;
}

async function ipOf(app: NestExpressApplication, headers: Record<string, string>) {
  const response = await request(app.getHttpServer())
    .get(`/${API_PREFIX}/test-ip`)
    .set(headers)
    .expect(200);
  return (response.body as { ip: string }).ip;
}

describe('Client IP: direct request from an untrusted peer', () => {
  let app: NestExpressApplication;

  beforeAll(async () => {
    // Only 10.9.9.9 is a trusted proxy, so the loopback test client is a direct client.
    app = await bootApp({ TRUST_PROXY: '10.9.9.9', TRUST_CLOUDFLARE: 'true' });
  });

  afterAll(async () => {
    await app.close();
  });

  it('ignores a forged CF-Connecting-IP', async () => {
    expect(await ipOf(app, { 'CF-Connecting-IP': SPOOFED })).toMatch(LOOPBACK);
  });

  it('ignores a forged X-Forwarded-For', async () => {
    expect(await ipOf(app, { 'X-Forwarded-For': SPOOFED })).toMatch(LOOPBACK);
  });
});

describe('Client IP: request through a trusted proxy', () => {
  let app: NestExpressApplication;

  beforeAll(async () => {
    app = await bootApp({ TRUST_PROXY: 'loopback', TRUST_CLOUDFLARE: 'true' });
  });

  afterAll(async () => {
    await app.close();
  });

  it('uses CF-Connecting-IP', async () => {
    expect(await ipOf(app, { 'CF-Connecting-IP': SPOOFED })).toBe(SPOOFED);
  });

  it('falls back to the proxy-reported IP when CF-Connecting-IP is not an IP', async () => {
    expect(
      await ipOf(app, { 'CF-Connecting-IP': 'not-an-ip', 'X-Forwarded-For': '198.51.100.4' }),
    ).toBe('198.51.100.4');
  });
});

describe('Client IP: trusted proxy without Cloudflare', () => {
  let app: NestExpressApplication;

  beforeAll(async () => {
    app = await bootApp({ TRUST_PROXY: 'loopback', TRUST_CLOUDFLARE: 'false' });
  });

  afterAll(async () => {
    await app.close();
  });

  it('ignores CF-Connecting-IP and uses X-Forwarded-For from the proxy', async () => {
    expect(
      await ipOf(app, { 'CF-Connecting-IP': SPOOFED, 'X-Forwarded-For': '198.51.100.4' }),
    ).toBe('198.51.100.4');
  });
});
