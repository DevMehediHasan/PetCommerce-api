import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';

import { AppException } from '../../core/errors/app-exception.js';
import { ErrorCode } from '../../core/errors/error-codes.js';
import {
  ADMIN_ACCESS_KEY,
  ADMIN_REAUTH_KEY,
  type AdminAccess,
  type RequestWithAdmin,
} from './admin-access.js';
import { AdminSessionService } from './admin-session.service.js';

/** Controller path metadata (Nest's PATH_METADATA). */
const PATH_METADATA = 'path';

/** Whether a controller class serves the admin API (path "admin" or "admin/…"). */
export function isAdminController(controller: object): boolean {
  const path = Reflect.getMetadata(PATH_METADATA, controller) as string | string[] | undefined;
  const paths = Array.isArray(path) ? path : [path ?? ''];
  return paths.some((p) => /^\/?admin(\/|$)/.test(p));
}

export const notLoggedIn = () =>
  new AppException(401, ErrorCode.UNAUTHENTICATED, 'Please log in to the admin panel.');

/**
 * Global guard for every `admin/*` route (runs after the rate limit and CSRF guards). Reads the
 * session from Postgres each time. DEFAULT DENY: a route without an access rule is refused.
 */
@Injectable()
export class AdminAuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly sessions: AdminSessionService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http' || !isAdminController(context.getClass())) return true;
    const http = context.switchToHttp();
    const request = http.getRequest<RequestWithAdmin>();
    const response = http.getResponse<Response>();
    response.setHeader('Cache-Control', 'private, no-store');

    const targets = [context.getHandler(), context.getClass()];
    const rule = this.reflector.getAllAndOverride<AdminAccess | undefined>(
      ADMIN_ACCESS_KEY,
      targets,
    );
    if (!rule) {
      throw new AppException(403, ErrorCode.FORBIDDEN, 'You do not have access to this.');
    }

    const admin = await this.resolve(request, response);
    if (rule.kind === 'public') return true;
    if (!admin) throw notLoggedIn();
    if (rule.kind === 'pre-auth') return true;

    if (admin.stage === 'enroll') {
      throw new AppException(
        403,
        ErrorCode.TOTP_ENROLLMENT_REQUIRED,
        'Set up two-factor authentication to continue.',
      );
    }
    if (admin.stage === 'totp') {
      throw new AppException(
        403,
        ErrorCode.TOTP_REQUIRED,
        'Enter the code from your authenticator app to continue.',
      );
    }
    if (rule.kind !== 'session' && admin.mustChangePassword) {
      throw new AppException(
        403,
        ErrorCode.PASSWORD_CHANGE_REQUIRED,
        'Please set a new password to continue.',
      );
    }
    if (rule.kind === 'permission' && !admin.permissions.has(rule.permission)) {
      throw new AppException(403, ErrorCode.FORBIDDEN, 'You do not have access to this.');
    }
    if (
      this.reflector.getAllAndOverride<boolean>(ADMIN_REAUTH_KEY, targets) &&
      !this.sessions.reauthFresh(admin)
    ) {
      throw new AppException(
        403,
        ErrorCode.REAUTH_REQUIRED,
        'Please confirm your password and authenticator code first.',
      );
    }
    return true;
  }

  private async resolve(request: RequestWithAdmin, response: Response) {
    const token = this.sessions.readToken(request as Request);
    const admin = token ? await this.sessions.lookup(token) : null;
    if (!admin) {
      if (this.sessions.hasCookie(request as Request)) this.sessions.clearCookie(response);
      return null;
    }
    request.admin = admin;
    return admin;
  }
}
