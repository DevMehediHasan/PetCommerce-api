import { Controller, Get, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';

import { InjectEnv } from '../config/config.module.js';
import type { Env } from '../config/env.js';
import { newCsrfToken, readCsrfCookie, setCsrfCookie } from './csrf.js';

@Controller('csrf')
export class CsrfController {
  constructor(@InjectEnv() private readonly env: Env) {}

  /**
   * GET /csrf → `{ token }` and the `ps_csrf` cookie. The frontend calls it when it has no
   * cookie yet; afterwards it reads the cookie and sends it as X-CSRF-Token.
   */
  @Get()
  token(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): { token: string } {
    // The cookie middleware already issued one on this response when the client had none.
    const issued = (response.locals as { csrfToken?: string }).csrfToken;
    const token = readCsrfCookie(request) ?? issued ?? newCsrfToken();
    if (!issued && !readCsrfCookie(request)) setCsrfCookie(response, token, this.env.COOKIE_SECURE);
    response.setHeader('Cache-Control', 'no-store');
    return { token };
  }
}
