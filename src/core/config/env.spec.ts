import { describe, expect, it } from 'vitest';

import { loadEnv } from './env.js';

const valid = {
  DATABASE_URL: 'postgresql://user:pass@localhost:5432/petshop',
  REDIS_URL: 'redis://localhost:6379',
  FRONTEND_ORIGIN: 'http://localhost:3000/',
  HASH_PEPPER: 'x'.repeat(32),
  INTERNAL_API_KEY: 'k'.repeat(32),
};

describe('loadEnv', () => {
  it('parses a valid environment and applies defaults', () => {
    const env = loadEnv(valid);
    expect(env.NODE_ENV).toBe('development');
    expect(env.PORT).toBe(4000);
    expect(env.FRONTEND_ORIGIN).toBe('http://localhost:3000');
    expect(env.TRUST_PROXY).toBe('loopback');
    expect(env.COOKIE_SECURE).toBe(true);
  });

  it('converts a numeric TRUST_PROXY to a hop count', () => {
    expect(loadEnv({ ...valid, TRUST_PROXY: '2' }).TRUST_PROXY).toBe(2);
  });

  it('lists every invalid variable in one error', () => {
    expect(() => loadEnv({ ...valid, DATABASE_URL: undefined, PORT: 'abc' })).toThrow(
      /DATABASE_URL[\s\S]*PORT|PORT[\s\S]*DATABASE_URL/,
    );
  });

  it('rejects a non-postgres database URL and a short pepper', () => {
    expect(() => loadEnv({ ...valid, DATABASE_URL: 'mysql://localhost/db' })).toThrow(
      /DATABASE_URL/,
    );
    expect(() => loadEnv({ ...valid, HASH_PEPPER: 'short' })).toThrow(/HASH_PEPPER/);
  });

  it('refuses insecure cookies in production', () => {
    expect(() => loadEnv({ ...valid, NODE_ENV: 'production', COOKIE_SECURE: 'false' })).toThrow(
      /COOKIE_SECURE/,
    );
  });
});
