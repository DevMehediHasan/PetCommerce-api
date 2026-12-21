import { Body, Controller, Get, HttpCode, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';

import type { Session } from '../../contract/types/index.js';
import {
  bdPhoneSchema,
  captchaTokenSchema,
  emailSchema,
  optionalEmailSchema,
  passwordSchema,
  personNameSchema,
  verificationTokenSchema,
} from '../../contract/validation.js';
import { RateLimit } from '../../core/rate-limit/rate-limit.decorator.js';
import { PER_IP_LIMITS } from '../otp/otp.constants.js';
import { resolveCustomer } from '../session/customer-auth.guard.js';
import { SessionService } from '../session/session.service.js';
import { AuthService } from './auth.service.js';

const otpLoginSchema = z.object({
  phone: bdPhoneSchema,
  phoneVerificationToken: verificationTokenSchema,
});
const passwordLoginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1).max(128),
  captchaToken: captchaTokenSchema,
});
const registerSchema = z.object({
  name: personNameSchema,
  phone: bdPhoneSchema,
  phoneVerificationToken: verificationTokenSchema,
  email: optionalEmailSchema,
  password: z
    .union([z.literal(''), passwordSchema])
    .optional()
    .transform((value) => value || undefined),
});

@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly sessions: SessionService,
  ) {}

  /**
   * The current session, or a JSON `null` (200) when logged out — never 401, which the
   * frontend treats as "session expired". A stale cookie is cleared.
   */
  @Get('session')
  async session(@Req() request: Request, @Res() response: Response): Promise<void> {
    const current = await resolveCustomer(this.sessions, request, response);
    response.setHeader('Cache-Control', 'no-store');
    response.json(
      current
        ? ({ user: current.user, expiresAt: current.expiresAt.toISOString() } satisfies Session)
        : null,
    );
  }

  @Post('login/otp')
  @HttpCode(200)
  loginWithOtp(
    @Body({ schema: otpLoginSchema }) body: z.output<typeof otpLoginSchema>,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<Session> {
    return this.auth.loginWithOtp(body, request, response);
  }

  @Post('login/password')
  @HttpCode(200)
  @RateLimit(PER_IP_LIMITS.passwordLogin)
  loginWithPassword(
    @Body({ schema: passwordLoginSchema }) body: z.output<typeof passwordLoginSchema>,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<Session> {
    return this.auth.loginWithPassword(body, request, response);
  }

  @Post('register')
  @HttpCode(201)
  register(
    @Body({ schema: registerSchema }) body: z.output<typeof registerSchema>,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<Session> {
    return this.auth.register(body, request, response);
  }

  @Post('logout')
  @HttpCode(204)
  async logout(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    await this.auth.logout(request, response);
  }
}
