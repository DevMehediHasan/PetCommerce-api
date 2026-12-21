import {
  type CanActivate,
  createParamDecorator,
  type ExecutionContext,
  Injectable,
} from '@nestjs/common';
import type { Request, Response } from 'express';

import { AppException } from '../../core/errors/app-exception.js';
import { ErrorCode } from '../../core/errors/error-codes.js';
import { type CustomerSession, SessionService } from './session.service.js';

export interface CurrentSession extends CustomerSession {
  token: string;
}

type RequestWithCustomer = Request & { customer?: CurrentSession };

/**
 * Resolves the customer session from the `ps_session` cookie (null when absent/invalid).
 * Clears a stale cookie and re-sends the cookie when the session was extended.
 */
export async function resolveCustomer(
  sessions: SessionService,
  request: Request,
  response: Response,
): Promise<CurrentSession | null> {
  const token = sessions.readToken(request);
  const session = token ? await sessions.lookup(token) : null;
  if (!token || !session) {
    if (sessions.hasCookie(request)) sessions.clearCookie(response);
    return null;
  }
  if (session.extended) sessions.setCookie(response, token, session.expiresAt);
  const current = { ...session, token };
  (request as RequestWithCustomer).customer = current;
  return current;
}

/**
 * Customer endpoints (/me/*): 401 UNAUTHENTICATED without a valid session. Responses are
 * `Cache-Control: private, no-store`.
 */
@Injectable()
export class CustomerAuthGuard implements CanActivate {
  constructor(private readonly sessions: SessionService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const http = context.switchToHttp();
    const response = http.getResponse<Response>();
    // Personal data: never stored by the browser or any shared cache.
    response.setHeader('Cache-Control', 'private, no-store');
    const customer = await resolveCustomer(this.sessions, http.getRequest<Request>(), response);
    if (!customer) {
      throw new AppException(
        401,
        ErrorCode.UNAUTHENTICATED,
        'Your session has expired. Please log in again.',
      );
    }
    return true;
  }
}

/** The session resolved by CustomerAuthGuard. */
export const CurrentCustomer = createParamDecorator(
  (_data: unknown, context: ExecutionContext): CurrentSession => {
    const customer = context.switchToHttp().getRequest<RequestWithCustomer>().customer;
    if (!customer) throw new Error('CurrentCustomer used without CustomerAuthGuard');
    return customer;
  },
);
