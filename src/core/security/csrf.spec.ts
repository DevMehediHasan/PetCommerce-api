import type { Request } from 'express';
import { describe, expect, it } from 'vitest';

import { newCsrfToken, readCsrfCookie, requestOrigin, tokensMatch } from './csrf.js';

const request = (headers: Record<string, string>, cookies: Record<string, string> = {}) =>
  ({ headers, cookies }) as unknown as Request;

describe('csrf helpers', () => {
  it('generates URL-safe tokens that pass the cookie format check', () => {
    const token = newCsrfToken();
    expect(readCsrfCookie(request({}, { ps_csrf: token }))).toBe(token);
    expect(readCsrfCookie(request({}, { ps_csrf: 'short' }))).toBeUndefined();
  });

  it('prefers Origin and falls back to the Referer origin', () => {
    expect(requestOrigin(request({ origin: 'https://shop.test' }))).toBe('https://shop.test');
    expect(requestOrigin(request({ referer: 'https://shop.test/checkout?x=1' }))).toBe(
      'https://shop.test',
    );
    expect(requestOrigin(request({ origin: 'null' }))).toBeNull();
    expect(requestOrigin(request({ referer: 'not a url' }))).toBeNull();
  });

  it('compares tokens exactly', () => {
    expect(tokensMatch('abc', 'abc')).toBe(true);
    expect(tokensMatch('abc', 'abd')).toBe(false);
    expect(tokensMatch('abc', 'abcd')).toBe(false);
  });
});
