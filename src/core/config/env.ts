import { z } from 'zod';

/**
 * Environment variables, validated once at startup. A missing or invalid value stops the app
 * (fail fast) with a list of every problem. Documented in .env.example.
 */

const bool = z
  .enum(['true', 'false', '1', '0'])
  .transform((value) => value === 'true' || value === '1');

const secret = (min: number) =>
  z.string().min(min, { error: `must be at least ${min} characters` });

/** Express "trust proxy" setting: a hop count, or a comma-separated list of names/CIDRs. */
/** Optional variable: an empty value (`NAME=` in .env) counts as unset. */
const optionalVar = <T extends z.ZodType>(schema: T) =>
  z.preprocess((value) => (value === '' ? undefined : value), schema.optional());

/**
 * S3-compatible object storage (uploads). Dev: RustFS from docker compose; production:
 * Cloudflare R2. Separate so scripts (pnpm storage:init) can validate only these.
 */
export const storageEnvShape = {
  /** S3 API endpoint, e.g. http://127.0.0.1:9000 (RustFS) or https://<account>.r2.cloudflarestorage.com */
  STORAGE_ENDPOINT: z.url({ protocol: /^https?$/ }),
  /** R2: "auto". RustFS/MinIO: any region name, e.g. us-east-1. */
  STORAGE_REGION: optionalVar(z.string().trim().min(1)).transform((value) => value ?? 'auto'),
  STORAGE_BUCKET: z
    .string()
    .regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/, { error: 'must be a valid S3 bucket name' }),
  STORAGE_ACCESS_KEY: z.string().min(1),
  STORAGE_SECRET_KEY: z.string().min(1),
  /** Public base URL objects are served from (bucket URL or CDN/custom domain), no trailing slash. */
  STORAGE_PUBLIC_URL: z
    .url({ protocol: /^https?$/ })
    .transform((value) => value.replace(/\/+$/, '')),
  /** Path-style URLs (http://host/bucket/key): true for RustFS/MinIO, false for R2. */
  STORAGE_FORCE_PATH_STYLE: optionalVar(bool).transform((value) => value ?? false),
};

const KEY_HELP =
  'must be 32 random bytes, base64-encoded ' +
  "(generate: node -e \"console.log(require('node:crypto').randomBytes(32).toString('base64'))\")";

/** A 32-byte key given as base64 (decoded to a Buffer). */
const base64Key32 = z
  .string({ error: `is required: ${KEY_HELP}` })
  .trim()
  .transform((value, ctx) => {
    const bytes = /^[A-Za-z0-9+/]+={0,2}$/.test(value) ? Buffer.from(value, 'base64') : null;
    if (!bytes || bytes.length !== 32) {
      ctx.addIssue({ code: 'custom', message: KEY_HELP });
      return z.NEVER;
    }
    return bytes;
  });

const trustProxy = z
  .string()
  .trim()
  .min(1)
  .transform((value) => (/^\d+$/.test(value) ? Number(value) : value));

export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65535).default(4000),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),

    DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
    REDIS_URL: z.url({ protocol: /^rediss?$/ }),

    /** Public origin of the Next.js site (CORS allow-list + CSRF Origin check). */
    FRONTEND_ORIGIN: z.url().transform((value) => new URL(value).origin),

    /** "loopback" when Caddy/Next run on the same host; a hop count or CIDR list otherwise. */
    TRUST_PROXY: trustProxy.default('loopback'),
    /** Read the client IP from CF-Connecting-IP (only behind Cloudflare). */
    TRUST_CLOUDFLARE: bool.default(false),

    /** Marks auth/CSRF cookies Secure. Must be true in production. */
    COOKIE_SECURE: bool.default(true),

    /** Global per-IP limit (requests per minute). */
    RATE_LIMIT_GLOBAL_PER_MINUTE: z.coerce.number().int().positive().default(300),

    /** Serve Swagger UI at /api/v1/docs (development only, ignored in production). */
    SWAGGER_ENABLED: bool.default(false),

    /** Pepper for hashing low-entropy secrets (OTP codes) and IPs. */
    HASH_PEPPER: secret(32),

    /**
     * Shared secret the Next.js server sends as X-Internal-Key on its server-side calls. With a
     * trusted peer (TRUST_PROXY) it skips the per-IP rate limits, which would otherwise count
     * every visitor's SSR request against the Next.js server's single IP.
     */
    INTERNAL_API_KEY: secret(32),

    /** Where OTP codes go. "console" prints them (development/test only). */
    SMS_PROVIDER: z.enum(['console']).default('console'),
    /** Shop-wide SMS cap per Bangladesh calendar day (SMS-pumping guard). */
    SMS_DAILY_CAP: z.coerce.number().int().positive().default(1000),
    /** Fixed OTP code for development/test (e.g. 123456). Forbidden in production. */
    OTP_DEV_FIXED_CODE: optionalVar(z.string().regex(/^\d{6}$/, { error: 'must be 6 digits' })),

    /** "none" accepts any non-empty token (development); "turnstile" verifies with Cloudflare. */
    CAPTCHA_PROVIDER: z.enum(['none', 'turnstile']).default('none'),
    TURNSTILE_SECRET_KEY: optionalVar(z.string()),

    ...storageEnvShape,

    /** Online payment gateway. "mock" = dev-only simulated gateway page (refused in production). */
    PAYMENT_GATEWAY: z.enum(['mock']).default('mock'),
    /**
     * Public base URL of this API including /api/v1 (e.g. https://shop.example/api/v1): the
     * gateway's IPN and return URLs are built from it. Required in production; without it
     * (development) the URLs are relative, which is enough for the mock gateway.
     */
    PUBLIC_API_URL: optionalVar(z.url().transform((value) => value.replace(/\/+$/, ''))),
    /** Run background job workers (order expiry, sweeps) in this process. */
    JOBS_ENABLED: optionalVar(bool).transform((value) => value ?? true),

    /** Encrypts admin TOTP secrets at rest (AES-256-GCM). 32 random bytes, base64. */
    ADMIN_TOTP_ENCRYPTION_KEY: base64Key32,
    /** The previous key during a key rotation (secrets encrypted with it still decrypt). */
    ADMIN_TOTP_ENCRYPTION_KEY_PREVIOUS: optionalVar(base64Key32),
    /** Issuer shown in the authenticator app. */
    ADMIN_TOTP_ISSUER: optionalVar(z.string().trim().min(1).max(64)).transform(
      (value) => value ?? 'PetShop Admin',
    ),

    /**
     * The Next.js revalidate endpoint (server-to-server, e.g. http://127.0.0.1:3000/api/revalidate).
     * Required in production; unset in development = storefront revalidation off (warning at
     * startup; admin saves still succeed).
     */
    REVALIDATE_URL: optionalVar(z.url({ protocol: /^https?$/ })),
    /** Sent as x-revalidate-secret; the same value as the frontend's REVALIDATE_SECRET. */
    REVALIDATE_SECRET: optionalVar(secret(32)),
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV === 'production' && !env.COOKIE_SECURE) {
      ctx.addIssue({
        code: 'custom',
        path: ['COOKIE_SECURE'],
        message: 'must be true in production',
      });
    }
    if (env.NODE_ENV === 'production' && env.OTP_DEV_FIXED_CODE) {
      ctx.addIssue({
        code: 'custom',
        path: ['OTP_DEV_FIXED_CODE'],
        message: 'must not be set in production',
      });
    }
    if (env.NODE_ENV === 'production' && env.SMS_PROVIDER === 'console') {
      ctx.addIssue({
        code: 'custom',
        path: ['SMS_PROVIDER'],
        message: 'console prints OTP codes; configure a real SMS gateway in production',
      });
    }
    if (env.NODE_ENV === 'production' && env.PAYMENT_GATEWAY === 'mock') {
      ctx.addIssue({
        code: 'custom',
        path: ['PAYMENT_GATEWAY'],
        message: 'mock takes no real money; configure a real gateway in production',
      });
    }
    if (env.NODE_ENV === 'production' && !env.PUBLIC_API_URL?.startsWith('https://')) {
      ctx.addIssue({
        code: 'custom',
        path: ['PUBLIC_API_URL'],
        message: 'is required in production (https, e.g. https://shop.example/api/v1)',
      });
    }
    if (env.NODE_ENV === 'production' && env.CAPTCHA_PROVIDER === 'none') {
      ctx.addIssue({
        code: 'custom',
        path: ['CAPTCHA_PROVIDER'],
        message: 'must be turnstile in production',
      });
    }
    if (env.NODE_ENV === 'production' && !env.STORAGE_PUBLIC_URL.startsWith('https://')) {
      ctx.addIssue({
        code: 'custom',
        path: ['STORAGE_PUBLIC_URL'],
        message: 'must be https in production',
      });
    }
    if (
      env.ADMIN_TOTP_ENCRYPTION_KEY_PREVIOUS &&
      env.ADMIN_TOTP_ENCRYPTION_KEY_PREVIOUS.equals(env.ADMIN_TOTP_ENCRYPTION_KEY)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['ADMIN_TOTP_ENCRYPTION_KEY_PREVIOUS'],
        message: 'must differ from ADMIN_TOTP_ENCRYPTION_KEY (leave it empty outside a rotation)',
      });
    }
    if (env.NODE_ENV === 'production' && !env.REVALIDATE_URL) {
      ctx.addIssue({
        code: 'custom',
        path: ['REVALIDATE_URL'],
        message: 'is required in production (the storefront would never refresh its cache)',
      });
    }
    if (env.REVALIDATE_URL && !env.REVALIDATE_SECRET) {
      ctx.addIssue({
        code: 'custom',
        path: ['REVALIDATE_SECRET'],
        message: 'is required when REVALIDATE_URL is set',
      });
    }
    if (env.CAPTCHA_PROVIDER === 'turnstile' && !env.TURNSTILE_SECRET_KEY) {
      ctx.addIssue({
        code: 'custom',
        path: ['TURNSTILE_SECRET_KEY'],
        message: 'is required when CAPTCHA_PROVIDER=turnstile',
      });
    }
  });

export type Env = z.output<typeof envSchema>;

/** Parses `source` (process.env by default) or throws one error listing every bad variable. */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const parsed = envSchema.safeParse(source);
  if (parsed.success) return parsed.data;
  const problems = parsed.error.issues
    .map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`)
    .join('\n');
  throw new Error(`Invalid environment configuration:\n${problems}`);
}
