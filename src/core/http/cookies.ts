import type { CookieOptions } from 'express';

/** Cookie names are part of the frontend contract (src/lib/auth/session-cookie.ts). */
export const COOKIE = {
  /** Customer session (httpOnly). */
  customerSession: 'ps_session',
  /** Admin session (httpOnly), never accepted by customer endpoints and vice versa. */
  adminSession: 'ps_admin_session',
  /** Double-submit CSRF token: readable by the frontend, echoed in X-CSRF-Token. */
  csrf: 'ps_csrf',
} as const;

export function baseCookieOptions(secure: boolean): CookieOptions {
  return { path: '/', sameSite: 'lax', secure };
}
