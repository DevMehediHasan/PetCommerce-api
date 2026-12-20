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
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV === 'production' && !env.COOKIE_SECURE) {
      ctx.addIssue({
        code: 'custom',
        path: ['COOKIE_SECURE'],
        message: 'must be true in production',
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
