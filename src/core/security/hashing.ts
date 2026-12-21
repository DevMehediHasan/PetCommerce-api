import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** sha256 hex — for high-entropy secrets (session/verification tokens) stored as lookups. */
export const sha256Hex = (value: string) => createHash('sha256').update(value).digest('hex');

/** HMAC-SHA256 hex with the server pepper — for low-entropy values (OTP codes, IPs, emails). */
export const pepperedHash = (pepper: string, value: string) =>
  createHmac('sha256', pepper).update(value).digest('hex');

/** Constant-time comparison of two hex digests. */
export function digestsEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right);
}

/** URL-safe random token (`bytes` of entropy). */
export const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url');
