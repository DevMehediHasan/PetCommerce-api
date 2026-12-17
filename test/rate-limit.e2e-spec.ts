import type { NestExpressApplication } from '@nestjs/platform-express';
import { Redis } from 'ioredis';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { API_PREFIX, createApp } from '../src/bootstrap.js';
import { testEnv } from './helpers/test-env.js';

describe('Global rate limit (needs Redis)', () => {
  let app: NestExpressApplication;
  const env = testEnv({ RATE_LIMIT_GLOBAL_PER_MINUTE: '3' });

  beforeAll(async () => {
    const redis = new Redis(env.REDIS_URL);
    await redis.flushdb();
    await redis.quit();
    app = await createApp(env);
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('allows the limit, then answers 429 RATE_LIMITED with Retry-After', async () => {
    for (let i = 0; i < 3; i++) {
      await request(app.getHttpServer()).get(`/${API_PREFIX}/csrf`).expect(200);
    }
    const blocked = await request(app.getHttpServer()).get(`/${API_PREFIX}/csrf`).expect(429);
    expect(blocked.body.code).toBe('RATE_LIMITED');
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    expect(blocked.body.details.retryAfterSeconds).toBeGreaterThan(0);
  });

  it('does not count health checks', async () => {
    await request(app.getHttpServer()).get(`/${API_PREFIX}/health`).expect(200);
  });
});
