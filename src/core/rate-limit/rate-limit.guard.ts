import { type CanActivate, type ExecutionContext, Injectable, Logger } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';

import { InjectEnv } from '../config/config.module.js';
import type { Env } from '../config/env.js';
import { AppException } from '../errors/app-exception.js';
import { ErrorCode } from '../errors/error-codes.js';
import { clientIp } from '../http/client-ip.js';
import { isTrustedInternalRequest } from '../security/internal-request.js';
import {
  RATE_LIMIT_KEY,
  type RateLimitPolicy,
  SKIP_GLOBAL_RATE_LIMIT_KEY,
} from './rate-limit.decorator.js';
import { RateLimitService } from './rate-limit.service.js';

/** 503 while a fail-closed dependency (Redis for OTP/login limits) is unreachable. */
export const serviceUnavailable = () =>
  new AppException(
    503,
    ErrorCode.SERVICE_UNAVAILABLE,
    'This is temporarily unavailable. Please try again in a few minutes.',
  );

/**
 * Global guard: a per-IP limit for every route plus any `@RateLimit()` policies. Fails OPEN when
 * Redis is down (logged) so an outage of the cache does not take the shop down, except policies
 * marked `failClosed` (OTP, login), which answer 503.
 */
@Injectable()
export class RateLimitGuard implements CanActivate {
  private readonly logger = new Logger(RateLimitGuard.name);

  constructor(
    private readonly reflector: Reflector,
    private readonly limits: RateLimitService,
    @InjectEnv() private readonly env: Env,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return true;
    const targets = [context.getHandler(), context.getClass()];
    const skipGlobal = this.reflector.getAllAndOverride<boolean>(
      SKIP_GLOBAL_RATE_LIMIT_KEY,
      targets,
    );
    const policies = [
      ...(skipGlobal
        ? []
        : [{ name: 'global', limit: this.env.RATE_LIMIT_GLOBAL_PER_MINUTE, windowSeconds: 60 }]),
      ...(this.reflector.getAllAndMerge<RateLimitPolicy[]>(RATE_LIMIT_KEY, targets) ?? []),
    ];
    if (!policies.length) return true;

    const http = context.switchToHttp();
    const request = http.getRequest<Request>();
    const response = http.getResponse<Response>();
    // Next.js server-side calls share one IP: key + trusted peer skips the per-IP limits.
    if (isTrustedInternalRequest(request, this.env.INTERNAL_API_KEY)) return true;
    const ip = clientIp(request, this.env.TRUST_CLOUDFLARE);

    for (const policy of policies) {
      let result;
      try {
        result = await this.limits.hit(policy.name, ip, policy.limit, policy.windowSeconds);
      } catch (error) {
        if (policy.failClosed) {
          this.logger.warn(
            `Rate limit "${policy.name}" failed closed: ${(error as Error).message}`,
          );
          throw serviceUnavailable();
        }
        this.logger.warn(`Rate limit skipped (Redis unavailable): ${(error as Error).message}`);
        continue;
      }
      if (!result.allowed) {
        response.setHeader('Retry-After', String(result.resetSeconds));
        throw new AppException(
          429,
          ErrorCode.RATE_LIMITED,
          'Too many requests. Please try again in a moment.',
          { retryAfterSeconds: result.resetSeconds },
        );
      }
    }
    return true;
  }
}
