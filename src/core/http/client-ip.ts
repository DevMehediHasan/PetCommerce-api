import { isIP } from 'node:net';

import type { Request } from 'express';

/**
 * The real client IP. Behind Cloudflare (TRUST_CLOUDFLARE=true) it is CF-Connecting-IP — only
 * safe when the origin accepts traffic from Cloudflare/Caddy alone (otherwise anyone could send
 * the header). Without it, Express's `req.ip`, which honours the "trust proxy" setting.
 */
export function clientIp(request: Request, trustCloudflare: boolean): string {
  if (trustCloudflare) {
    const header = request.headers['cf-connecting-ip'];
    const value = Array.isArray(header) ? header[0] : header;
    if (value && isIP(value.trim())) return value.trim();
  }
  return request.ip ?? request.socket.remoteAddress ?? 'unknown';
}
