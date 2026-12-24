import { describe, expect, it } from 'vitest';

import { loadEnv } from './env.js';

const valid = {
  DATABASE_URL: 'postgresql://user:pass@localhost:5432/petshop',
  REDIS_URL: 'redis://localhost:6379',
  FRONTEND_ORIGIN: 'http://localhost:3000/',
  HASH_PEPPER: 'x'.repeat(32),
  INTERNAL_API_KEY: 'k'.repeat(32),
  ADMIN_TOTP_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString('base64'),
  STORAGE_ENDPOINT: 'http://127.0.0.1:9000',
  STORAGE_BUCKET: 'petshop-media',
  STORAGE_ACCESS_KEY: 'access',
  STORAGE_SECRET_KEY: 'secret',
  STORAGE_PUBLIC_URL: 'http://127.0.0.1:9000/petshop-media/',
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

  it('requires ADMIN_TOTP_ENCRYPTION_KEY as exactly 32 base64-encoded bytes', () => {
    const without: Record<string, string> = { ...valid };
    delete without.ADMIN_TOTP_ENCRYPTION_KEY;
    expect(() => loadEnv(without)).toThrow(/ADMIN_TOTP_ENCRYPTION_KEY: is required: must be 32/);
    for (const bad of ['', 'not base64!', Buffer.alloc(16).toString('base64')]) {
      expect(() => loadEnv({ ...valid, ADMIN_TOTP_ENCRYPTION_KEY: bad })).toThrow(
        /ADMIN_TOTP_ENCRYPTION_KEY: must be 32 random bytes, base64-encoded/,
      );
    }
    const env = loadEnv(valid);
    expect(env.ADMIN_TOTP_ENCRYPTION_KEY.length).toBe(32);
    expect(env.ADMIN_TOTP_ISSUER).toBe('PetShop Admin');
    expect(() =>
      loadEnv({ ...valid, ADMIN_TOTP_ENCRYPTION_KEY_PREVIOUS: valid.ADMIN_TOTP_ENCRYPTION_KEY }),
    ).toThrow(/ADMIN_TOTP_ENCRYPTION_KEY_PREVIOUS: must differ/);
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

  it('OTP / SMS / captcha: development defaults, empty values are unset', () => {
    const env = loadEnv({ ...valid, OTP_DEV_FIXED_CODE: '', TURNSTILE_SECRET_KEY: '' });
    expect(env.OTP_DEV_FIXED_CODE).toBeUndefined();
    expect(env.TURNSTILE_SECRET_KEY).toBeUndefined();
    expect(env.SMS_PROVIDER).toBe('console');
    expect(env.CAPTCHA_PROVIDER).toBe('none');
    expect(env.SMS_DAILY_CAP).toBe(1000);
    expect(loadEnv({ ...valid, OTP_DEV_FIXED_CODE: '123456' }).OTP_DEV_FIXED_CODE).toBe('123456');
    expect(() => loadEnv({ ...valid, OTP_DEV_FIXED_CODE: '12345' })).toThrow(/OTP_DEV_FIXED_CODE/);
  });

  it('production forbids the fixed OTP, console SMS and no captcha', () => {
    const production = { ...valid, NODE_ENV: 'production', OTP_DEV_FIXED_CODE: '123456' };
    expect(() => loadEnv(production)).toThrow(/OTP_DEV_FIXED_CODE/);
    expect(() => loadEnv(production)).toThrow(/SMS_PROVIDER/);
    expect(() => loadEnv(production)).toThrow(/CAPTCHA_PROVIDER/);
    expect(() => loadEnv(production)).toThrow(/PAYMENT_GATEWAY/);
    expect(() => loadEnv(production)).toThrow(/PUBLIC_API_URL/);
    expect(() => loadEnv({ ...production, PUBLIC_API_URL: 'http://shop.example/api/v1' })).toThrow(
      /PUBLIC_API_URL/,
    );
  });

  it('PUBLIC_API_URL is optional outside production; a trailing slash is dropped', () => {
    expect(loadEnv(valid).PUBLIC_API_URL).toBeUndefined();
    expect(
      loadEnv({ ...valid, PUBLIC_API_URL: 'https://shop.example/api/v1/' }).PUBLIC_API_URL,
    ).toBe('https://shop.example/api/v1');
  });

  it('revalidation: optional in development, required in production, secret with the URL', () => {
    expect(loadEnv(valid).REVALIDATE_URL).toBeUndefined();
    expect(() => loadEnv({ ...valid, NODE_ENV: 'production' })).toThrow(/REVALIDATE_URL/);
    const url = 'http://127.0.0.1:3000/api/revalidate';
    expect(() => loadEnv({ ...valid, REVALIDATE_URL: url })).toThrow(
      /REVALIDATE_SECRET: is required when REVALIDATE_URL is set/,
    );
    expect(() => loadEnv({ ...valid, REVALIDATE_URL: url, REVALIDATE_SECRET: 'short' })).toThrow(
      /REVALIDATE_SECRET: must be at least 32/,
    );
    expect(() => loadEnv({ ...valid, REVALIDATE_URL: 'ftp://x' })).toThrow(/REVALIDATE_URL/);
    const ok = loadEnv({ ...valid, REVALIDATE_URL: url, REVALIDATE_SECRET: 'x'.repeat(32) });
    expect(ok.REVALIDATE_URL).toBe(url);
  });

  it('turnstile needs its secret key', () => {
    expect(() => loadEnv({ ...valid, CAPTCHA_PROVIDER: 'turnstile' })).toThrow(
      /TURNSTILE_SECRET_KEY/,
    );
    expect(
      loadEnv({ ...valid, CAPTCHA_PROVIDER: 'turnstile', TURNSTILE_SECRET_KEY: 's' })
        .CAPTCHA_PROVIDER,
    ).toBe('turnstile');
  });

  it('storage: required, defaults for region/path style, public URL without trailing slash', () => {
    const env = loadEnv({ ...valid, STORAGE_REGION: '', STORAGE_FORCE_PATH_STYLE: '' });
    expect(env.STORAGE_REGION).toBe('auto');
    expect(env.STORAGE_FORCE_PATH_STYLE).toBe(false);
    expect(env.STORAGE_PUBLIC_URL).toBe('http://127.0.0.1:9000/petshop-media');
    expect(loadEnv({ ...valid, STORAGE_FORCE_PATH_STYLE: 'true' }).STORAGE_FORCE_PATH_STYLE).toBe(
      true,
    );
    expect(() => loadEnv({ ...valid, STORAGE_BUCKET: undefined })).toThrow(/STORAGE_BUCKET/);
    expect(() => loadEnv({ ...valid, STORAGE_BUCKET: 'Bad_Bucket' })).toThrow(/STORAGE_BUCKET/);
    expect(() => loadEnv({ ...valid, STORAGE_ENDPOINT: 'ftp://x' })).toThrow(/STORAGE_ENDPOINT/);
    expect(() =>
      loadEnv({
        ...valid,
        NODE_ENV: 'production',
        STORAGE_PUBLIC_URL: 'http://media.example.com',
      }),
    ).toThrow(/STORAGE_PUBLIC_URL: must be https/);
  });
});
