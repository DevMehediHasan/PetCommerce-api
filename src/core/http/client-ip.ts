import { isIP } from 'node:net';

import type { Request } from 'express';

type TrustFn = (address: string, hop: number) => boolean;

/**
 * Whether the direct TCP peer is a trusted proxy, per Express's compiled "trust proxy" setting
 * (TRUST_PROXY). A header added by an untrusted peer is just client input.
 */
export function peerIsTrusted(request: Request): boolean {
  const peer = request.socket.remoteAddress;
  if (!peer) return false;
  const trust = request.app.get('trust proxy fn') as TrustFn | undefined;
  return typeof trust === 'function' && trust(peer, 0);
}

/**
 * The real client IP.
 *
 * Behind Cloudflare (TRUST_CLOUDFLARE=true) it is CF-Connecting-IP, but ONLY when the request
 * arrives from a trusted proxy (Caddy on loopback, see TRUST_PROXY). The proxy must itself
 * accept that header only from Cloudflare's ranges and overwrite it otherwise (see README,
 * Deployment). A direct request with a forged header falls back to `req.ip`.
 *
 * Otherwise Express's `req.ip`, which honours X-Forwarded-For from trusted proxies only.
 */
export function clientIp(request: Request, trustCloudflare: boolean): string {
  if (trustCloudflare && peerIsTrusted(request)) {
    const header = request.headers['cf-connecting-ip'];
    const value = (Array.isArray(header) ? header[0] : header)?.trim();
    if (value && isIP(value)) return value;
  }
  return request.ip ?? request.socket.remoteAddress ?? 'unknown';
}
