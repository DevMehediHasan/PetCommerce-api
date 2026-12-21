import { Body, Controller, HttpCode, Post } from '@nestjs/common';
import { z } from 'zod';

import type { OtpRequestResult, OtpVerifyResult } from '../../contract/types/index.js';
import { bdPhoneSchema, captchaTokenSchema, otpCodeSchema } from '../../contract/validation.js';
import { RateLimit } from '../../core/rate-limit/rate-limit.decorator.js';
import { OTP_PURPOSES, PER_IP_LIMITS } from './otp.constants.js';
import { OtpService } from './otp.service.js';

const purposeSchema = z.enum(OTP_PURPOSES, { error: 'Unknown verification purpose.' });

const requestSchema = z.object({
  phone: bdPhoneSchema,
  purpose: purposeSchema,
  // Accepted but not required or checked (like the mock): the frontend re-sends the same widget
  // token on "Resend code", which a single-use Turnstile check would reject.
  captchaToken: captchaTokenSchema,
});

const verifySchema = z.object({
  phone: bdPhoneSchema,
  purpose: purposeSchema,
  code: otpCodeSchema,
});

@Controller('otp')
export class OtpController {
  constructor(private readonly otp: OtpService) {}

  @Post('request')
  @HttpCode(200)
  @RateLimit(PER_IP_LIMITS.otpRequest)
  request(
    @Body({ schema: requestSchema }) body: z.output<typeof requestSchema>,
  ): Promise<OtpRequestResult> {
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
