import { SetMetadata } from '@nestjs/common';

export interface RateLimitPolicy {
  /** Bucket name, e.g. "auth-login". */
  name: string;
  limit: number;
  windowSeconds: number;
  /**
   * When Redis is unreachable: false (default) lets the request through (shop stays up);
   * true answers 503 SERVICE_UNAVAILABLE — for OTP and login, where an unlimited window would
   * open brute force / SMS abuse.
   */
  failClosed?: boolean;
}

export const RATE_LIMIT_KEY = 'rate-limit:policies';
export const SKIP_GLOBAL_RATE_LIMIT_KEY = 'rate-limit:skip-global';

/**
 * Extra per-IP limits for a route or controller (on top of the global limit), e.g.
 * `@RateLimit({ name: 'contact', limit: 3, windowSeconds: 600 })`. Per-phone/per-account limits
 * need request data and are enforced in the service with RateLimitService.
 */
export const RateLimit = (...policies: RateLimitPolicy[]) => SetMetadata(RATE_LIMIT_KEY, policies);

/** Excludes a route from the global per-IP limit (health checks, gateway callbacks). */
export const SkipGlobalRateLimit = () => SetMetadata(SKIP_GLOBAL_RATE_LIMIT_KEY, true);
