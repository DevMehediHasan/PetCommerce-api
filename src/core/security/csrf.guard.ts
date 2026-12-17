import { type CanActivate, type ExecutionContext, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request } from 'express';

import { InjectEnv } from '../config/config.module.js';
import type { Env } from '../config/env.js';
import { AppException } from '../errors/app-exception.js';
import { ErrorCode } from '../errors/error-codes.js';
import { CSRF_HEADER, readCsrfCookie, requestOrigin, SAFE_METHODS, tokensMatch } from './csrf.js';

export const SKIP_CSRF_KEY = 'security:skip-csrf';

/**
 * Opt-out for server-to-server endpoints that carry no browser cookies and verify the caller
 * another way (payment gateway IPN with signature + server-side verification, webhooks).
 */
export const SkipCsrf = () => SetMetadata(SKIP_CSRF_KEY, true);

/**
 * Cookie auth ⇒ every state-changing request must (1) come from the frontend origin
 * (Origin, or Referer when Origin is absent) and (2) echo the `ps_csrf` cookie in X-CSRF-Token
 * (double submit). Safe methods (GET/HEAD/OPTIONS) must never change state.
 */
@Injectable()
export class CsrfGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @InjectEnv() private readonly env: Env,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    if (context.getType() !== 'http') return true;
    const request = context.switchToHttp().getRequest<Request>();
    if (SAFE_METHODS.has(request.method)) return true;
    const skip = this.reflector.getAllAndOverride<boolean>(SKIP_CSRF_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (skip) return true;

    const origin = requestOrigin(request);
    const header = request.headers[CSRF_HEADER];
    const cookie = readCsrfCookie(request);
    const valid =
      origin === this.env.FRONTEND_ORIGIN &&
      typeof header === 'string' &&
      cookie !== undefined &&
      tokensMatch(header, cookie);
    if (!valid) {
      throw new AppException(
        403,
        ErrorCode.CSRF_FAILED,
        'Your session needs a refresh. Please reload the page and try again.',
      );
    }
    return true;
  }
}
