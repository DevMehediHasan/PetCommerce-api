import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

import type { NextFunction, Request, Response } from 'express';

import { baseCookieOptions, COOKIE } from '../http/cookies.js';

export const CSRF_HEADER = 'x-csrf-token';
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;
export const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function newCsrfToken(): string {
  return randomBytes(32).toString('base64url');
}

export function readCsrfCookie(request: Request): string | undefined {
  const value = (request.cookies as Record<string, unknown> | undefined)?.[COOKIE.csrf];
  return typeof value === 'string' && TOKEN_PATTERN.test(value) ? value : undefined;
}

export function setCsrfCookie(response: Response, token: string, secure: boolean): void {
  // Not httpOnly on purpose: the frontend reads it and echoes it in X-CSRF-Token.
  response.cookie(COOKIE.csrf, token, { ...baseCookieOptions(secure), httpOnly: false });
}

/** Constant-time string comparison (hash first so lengths are equal). */
export function tokensMatch(a: string, b: string): boolean {
  const left = createHash('sha256').update(a).digest();
  const right = createHash('sha256').update(b).digest();
  return timingSafeEqual(left, right);
}

/**
 * Issues the double-submit CSRF cookie to any client that has none yet, so the first mutating
 * request already has a token to echo. `GET /csrf` does the same explicitly.
 */
export function csrfCookieMiddleware(secure: boolean) {
  return (request: Request, response: Response, next: NextFunction): void => {
    if (!readCsrfCookie(request)) {
      const token = newCsrfToken();
      setCsrfCookie(response, token, secure);
      (response.locals as { csrfToken?: string }).csrfToken = token;
    }
    next();
  };
}

/** Origin of the request from Origin, else Referer; null when neither is usable. */
export function requestOrigin(request: Request): string | null {
  const origin = request.headers.origin;
  if (origin && origin !== 'null') return origin;
  const referer = request.headers.referer;
  if (!referer) return null;
  try {
    return new URL(referer).origin;
  } catch {
    return null;
  }
}
