import { type Env, loadEnv } from '../../src/core/config/env.js';

export const TEST_ORIGIN = 'http://localhost:3000';

/** Test configuration; override per suite (e.g. unreachable services for failure paths). */
export function testEnv(overrides: Record<string, string> = {}): Env {
  return loadEnv({
    NODE_ENV: 'test',
    LOG_LEVEL: 'fatal',
    DATABASE_URL:
      process.env.DATABASE_URL_TEST ?? 'postgresql://petshop:petshop@localhost:5432/petshop_test',
    REDIS_URL: process.env.REDIS_URL_TEST ?? 'redis://localhost:6379/15',
    FRONTEND_ORIGIN: TEST_ORIGIN,
    HASH_PEPPER: 'test-pepper-test-pepper-test-pepper!!',
    COOKIE_SECURE: 'false',
    ...overrides,
  });
}
