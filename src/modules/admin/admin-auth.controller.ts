import { Body, Controller, Delete, Get, HttpCode, Param, Post, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';

import { captchaTokenSchema, emailSchema } from '../../contract/validation.js';
import { RateLimit } from '../../core/rate-limit/rate-limit.decorator.js';
import {
  AdminAuthenticated,
  AdminPreAuth,
  AdminPublic,
  AdminSessionOnly,
  CurrentAdmin,
  OptionalAdmin,
  RequireReauth,
} from './admin-access.js';
import { AdminAuthService, type AdminSessionView } from './admin-auth.service.js';
import type { AdminPrincipal } from './admin-session.service.js';
import { adminPasswordSchema } from './password-policy.js';

const loginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1).max(128),
  captchaToken: captchaTokenSchema,
});
const totpCodeSchema = z
  .string()
  .trim()
  .regex(/^\d{6}$/, { error: 'Enter the 6-digit code' });
const recoveryCodeSchema = z.string().trim().min(16).max(32);
const secondFactorSchema = z
  .object({ code: totpCodeSchema.optional(), recoveryCode: recoveryCodeSchema.optional() })
  .refine((value) => (value.code === undefined) !== (value.recoveryCode === undefined), {
    error: 'Enter either the authenticator code or a recovery code',
    path: ['code'],
  });
const enrollConfirmSchema = z.object({ code: totpCodeSchema });
const reauthSchema = z
  .object({
    password: z.string().min(1).max(128),
    code: totpCodeSchema.optional(),
    recoveryCode: recoveryCodeSchema.optional(),
  })
  .refine((value) => (value.code === undefined) !== (value.recoveryCode === undefined), {
    error: 'Enter either the authenticator code or a recovery code',
    path: ['code'],
  });
const passwordSchema = z.object({ newPassword: adminPasswordSchema });
const idSchema = z.uuid();

/** Login, failed TOTP and re-auth: strict per-IP limits, refused while Redis is down. */
const LOGIN_LIMIT = { name: 'admin-login', limit: 30, windowSeconds: 15 * 60, failClosed: true };
const SECOND_FACTOR_LIMIT = {
  name: 'admin-2fa',
  limit: 30,
  windowSeconds: 15 * 60,
  failClosed: true,
};

@Controller('admin/auth')
export class AdminAuthController {
  constructor(private readonly auth: AdminAuthService) {}

  /** The admin session, or JSON `null` (200) when logged out. */
  @Get('session')
  @AdminPublic()
  session(@OptionalAdmin() admin: AdminPrincipal | null, @Res() response: Response): void {
    response.json(admin ? this.auth.view(admin) : null);
  }

  @Post('login')
  @HttpCode(200)
  @AdminPublic()
  @RateLimit(LOGIN_LIMIT)
  login(
    @Body({ schema: loginSchema }) body: z.output<typeof loginSchema>,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<{ stage: 'enroll' | 'totp' }> {
    return this.auth.login(body, request, response);
  }

  @Post('totp/enroll/start')
  @HttpCode(200)
  @AdminPreAuth()
  enrollStart(@CurrentAdmin() admin: AdminPrincipal) {
    return this.auth.enrollStart(admin);
  }

  @Post('totp/enroll/confirm')
  @HttpCode(200)
  @AdminPreAuth()
  @RateLimit(SECOND_FACTOR_LIMIT)
  enrollConfirm(
    @CurrentAdmin() admin: AdminPrincipal,
    @Body({ schema: enrollConfirmSchema }) body: z.output<typeof enrollConfirmSchema>,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    return this.auth.enrollConfirm(admin, body.code, request, response);
  }

  @Post('totp/verify')
  @HttpCode(200)
  @AdminPreAuth()
  @RateLimit(SECOND_FACTOR_LIMIT)
  verify(
    @CurrentAdmin() admin: AdminPrincipal,
    @Body({ schema: secondFactorSchema }) body: z.output<typeof secondFactorSchema>,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<AdminSessionView> {
    return this.auth.verify(admin, body, request, response);
  }

  @Post('logout')
  @HttpCode(204)
  @AdminPreAuth()
  async logout(
    @CurrentAdmin() admin: AdminPrincipal,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    await this.auth.logout(request, response, admin);
  }

  @Post('logout-all')
  @HttpCode(204)
  @AdminSessionOnly()
  async logoutAll(
    @CurrentAdmin() admin: AdminPrincipal,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    await this.auth.logoutAll(request, response, admin);
  }

  @Post('reauth')
  @HttpCode(200)
  @AdminSessionOnly()
  @RateLimit(SECOND_FACTOR_LIMIT)
  reauth(
    @CurrentAdmin() admin: AdminPrincipal,
    @Body({ schema: reauthSchema }) body: z.output<typeof reauthSchema>,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ) {
    return this.auth.reauth(admin, body, request, response);
  }

  @Post('password')
  @HttpCode(200)
  @AdminSessionOnly()
  @RequireReauth()
  changePassword(
    @CurrentAdmin() admin: AdminPrincipal,
    @Body({ schema: passwordSchema }) body: z.output<typeof passwordSchema>,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<AdminSessionView> {
    return this.auth.changePassword(admin, body.newPassword, request, response);
  }

  @Get('sessions')
  @AdminAuthenticated()
  sessions(@CurrentAdmin() admin: AdminPrincipal) {
    return this.auth.listSessions(admin);
  }

  @Delete('sessions/:id')
  @HttpCode(204)
  @AdminAuthenticated()
  async revokeSession(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: idSchema }) id: string,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    await this.auth.revokeSession(admin, id, request, response);
  }

  @Post('recovery-codes')
  @HttpCode(200)
  @AdminAuthenticated()
  @RequireReauth()
  regenerateRecoveryCodes(@CurrentAdmin() admin: AdminPrincipal, @Req() request: Request) {
    return this.auth.regenerateRecoveryCodes(admin, request);
  }

  /** Own authenticator lost/replaced: 2FA cleared, signed out, enroll at the next login. */
  @Post('totp/reset')
  @HttpCode(204)
  @AdminAuthenticated()
  @RequireReauth()
  async resetTotp(
    @CurrentAdmin() admin: AdminPrincipal,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    await this.auth.resetOwnTotp(admin, request, response);
  }
}
