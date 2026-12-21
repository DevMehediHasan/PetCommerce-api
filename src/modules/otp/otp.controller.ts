import { Body, Controller, HttpCode, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';

import type { OtpRequestResult, OtpVerifyResult } from '../../contract/types/index.js';
import { bdPhoneSchema, captchaTokenSchema, otpCodeSchema } from '../../contract/validation.js';
import { CaptchaService } from '../../core/captcha/captcha.service.js';
import { InjectEnv } from '../../core/config/config.module.js';
import type { Env } from '../../core/config/env.js';
import { clientIp } from '../../core/http/client-ip.js';
import { RateLimit } from '../../core/rate-limit/rate-limit.decorator.js';
import { OTP_PURPOSES, PER_IP_LIMITS } from './otp.constants.js';
import { OtpService } from './otp.service.js';

const purposeSchema = z.enum(OTP_PURPOSES, { error: 'Unknown verification purpose.' });

const requestSchema = z.object({
  phone: bdPhoneSchema,
  purpose: purposeSchema,
  // Checked only with CAPTCHA_PROVIDER=turnstile (none: optional, like the mock). Turnstile
  // tokens are single use, so every send, "Resend code" included, needs a fresh token.
  captchaToken: captchaTokenSchema,
});

const verifySchema = z.object({
  phone: bdPhoneSchema,
  purpose: purposeSchema,
  code: otpCodeSchema,
});

@Controller('otp')
export class OtpController {
  constructor(
    private readonly otp: OtpService,
    private readonly captcha: CaptchaService,
    @InjectEnv() private readonly env: Env,
  ) {}

  @Post('request')
  @HttpCode(200)
  @RateLimit(PER_IP_LIMITS.otpRequest)
  async request(
    @Body({ schema: requestSchema }) body: z.output<typeof requestSchema>,
    @Req() request: Request,
  ): Promise<OtpRequestResult> {
    await this.captcha.verifyWhenEnforced(
      body.captchaToken,
      clientIp(request, this.env.TRUST_CLOUDFLARE),
    );
    return this.otp.request(body.phone, body.purpose);
  }

  @Post('verify')
  @HttpCode(200)
  @RateLimit(PER_IP_LIMITS.otpVerify)
  verify(
    @Body({ schema: verifySchema }) body: z.output<typeof verifySchema>,
  ): Promise<OtpVerifyResult> {
    return this.otp.verify(body.phone, body.purpose, body.code);
  }
}
