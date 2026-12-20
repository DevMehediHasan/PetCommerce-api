import { type Env, loadEnv } from '../../src/core/config/env.js';

export const TEST_ORIGIN = 'http://localhost:3000';

// Defaults match docker-compose.yml (Postgres on host port 5433, never the native 5432).
export const TEST_DATABASE_URL =
  process.env.DATABASE_URL_TEST ?? 'postgresql://petshop:petshop@127.0.0.1:5433/petshop_test';
export const TEST_REDIS_URL = process.env.REDIS_URL_TEST ?? 'redis://127.0.0.1:6379/15';

/** Test configuration; override per suite (e.g. unreachable services for failure paths). */
export function testEnv(overrides: Record<string, string> = {}): Env {
  return loadEnv({
    NODE_ENV: 'test',
    LOG_LEVEL: 'fatal',
    DATABASE_URL: TEST_DATABASE_URL,
    REDIS_URL: TEST_REDIS_URL,
    FRONTEND_ORIGIN: TEST_ORIGIN,
    HASH_PEPPER: 'test-pepper-test-pepper-test-pepper!!',
    COOKIE_SECURE: 'false',
    ...overrides,
  });
}
