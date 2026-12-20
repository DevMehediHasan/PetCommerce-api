import {
  type CallHandler,
  type ExecutionContext,
  Injectable,
  type NestInterceptor,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Response } from 'express';
import type { Observable } from 'rxjs';

import { COOKIE } from './cookies.js';

const PUBLIC_CACHE_KEY = 'http:public-cache';

interface PublicCacheOptions {
  maxAge: number;
  staleWhileRevalidate: number;
}

/**
 * Anonymous, shareable GET response: `Cache-Control: public, max-age, stale-while-revalidate`
 * (Express adds a weak ETag, so revalidation answers 304). Such a response must never carry a
 * per-visitor cookie, so the CSRF cookie the middleware may have set is removed; the frontend
 * gets its token from GET /csrf (no-store).
 */
export const PublicCache = (maxAge = 60, staleWhileRevalidate = 300) =>
  SetMetadata(PUBLIC_CACHE_KEY, { maxAge, staleWhileRevalidate } satisfies PublicCacheOptions);

function withoutCookie(header: string | number | string[] | undefined, name: string) {
  if (header === undefined) return undefined;
  const list = (Array.isArray(header) ? header : [String(header)]).filter(
    (cookie) => !cookie.startsWith(`${name}=`),
  );
  return list.length ? list : undefined;
}

@Injectable()
export class PublicCacheInterceptor implements NestInterceptor {
  constructor(private readonly reflector: Reflector) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const options = this.reflector.getAllAndOverride<PublicCacheOptions | undefined>(
      PUBLIC_CACHE_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (options && context.getType() === 'http') {
      const response = context.switchToHttp().getResponse<Response>();
      const cookies = withoutCookie(response.getHeader('Set-Cookie'), COOKIE.csrf);
      if (cookies) response.setHeader('Set-Cookie', cookies);
      else response.removeHeader('Set-Cookie');
      response.setHeader(
        'Cache-Control',
        `public, max-age=${options.maxAge}, stale-while-revalidate=${options.staleWhileRevalidate}`,
      );
    }
    return next.handle();
  }
}
