import { type Env, loadEnv } from '../../src/core/config/env.js';

export const TEST_ORIGIN = 'http://localhost:3000';

/**
 * E2E connection settings come from the environment only (vitest.e2e.config.ts loads .env):
 * no hardcoded credentials in the repo. Missing → a clear error before any suite runs.
 */
function requiredTestEnv(name: 'DATABASE_URL_TEST' | 'REDIS_URL_TEST'): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(
      `${name} is not set. Add it to .env (see .env.example), e.g. the docker compose ` +
        `Postgres on 127.0.0.1:5433 (database name ending in "_test") / Redis on 127.0.0.1:6379.`,
    );
  }
  return value;
}

export const TEST_DATABASE_URL = requiredTestEnv('DATABASE_URL_TEST');
export const TEST_REDIS_URL = requiredTestEnv('REDIS_URL_TEST');

/** Every OTP in the e2e tests (OTP_DEV_FIXED_CODE). */
export const TEST_OTP_CODE = '123456';

/** Fixed fake key for the e2e tests (the real one lives in .env). */
export const TEST_INTERNAL_API_KEY = 'test-internal-key-test-internal-key-0001';

/** Test configuration; override per suite (e.g. unreachable services for failure paths). */
export function testEnv(overrides: Record<string, string> = {}): Env {
  return loadEnv({
    NODE_ENV: 'test',
    LOG_LEVEL: 'fatal',
    DATABASE_URL: TEST_DATABASE_URL,
    REDIS_URL: TEST_REDIS_URL,
    FRONTEND_ORIGIN: TEST_ORIGIN,
    HASH_PEPPER: 'test-pepper-test-pepper-test-pepper!!',
    INTERNAL_API_KEY: TEST_INTERNAL_API_KEY,
    OTP_DEV_FIXED_CODE: TEST_OTP_CODE,
    COOKIE_SECURE: 'false',
    ...overrides,
  });
}
