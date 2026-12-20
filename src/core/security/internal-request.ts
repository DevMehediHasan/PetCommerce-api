import { createHash, timingSafeEqual } from 'node:crypto';

import type { Request } from 'express';

import { peerIsTrusted } from '../http/client-ip.js';

export const INTERNAL_KEY_HEADER = 'x-internal-key';

const digest = (value: string) => createHash('sha256').update(value).digest();

/**
 * A server-side call from the Next.js server: the X-Internal-Key header matches INTERNAL_API_KEY
 * (constant-time) AND the direct peer is a trusted proxy/host per TRUST_PROXY. The key alone is
 * not enough, so a leaked key cannot be used from the internet to skip rate limits.
 */
export function isTrustedInternalRequest(request: Request, internalApiKey: string): boolean {
  const header = request.headers[INTERNAL_KEY_HEADER];
  const value = Array.isArray(header) ? header[0] : header;
  if (!value) return false;
  if (!timingSafeEqual(digest(value), digest(internalApiKey))) return false;
  return peerIsTrusted(request);
}
