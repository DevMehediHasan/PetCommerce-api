import { Global, Injectable, Logger, Module } from '@nestjs/common';

import { InjectEnv } from '../config/config.module.js';
import type { Env } from '../config/env.js';
import { AppException } from '../errors/app-exception.js';
import { ErrorCode } from '../errors/error-codes.js';

const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const TIMEOUT_MS = 5_000;

const required = () =>
  new AppException(400, ErrorCode.CAPTCHA_REQUIRED, 'Please complete the human verification.');
const failed = () =>
  new AppException(400, ErrorCode.CAPTCHA_REQUIRED, 'Verification failed, try again');

/**
 * Human verification for password login, order create, contact and OTP request (frontend
 * sends `captchaToken`). CAPTCHA_PROVIDER=none accepts any non-empty token (development);
 * "turnstile" checks it with Cloudflare's siteverify (single use, bound to the client IP).
 */
@Injectable()
export class CaptchaService {
  private readonly logger = new Logger(CaptchaService.name);

  constructor(@InjectEnv() private readonly env: Env) {}

  /**
   * Like verify(), but only when a real provider is configured. For OTP request: the mock
   * (and CAPTCHA_PROVIDER=none) treats the token as optional there, while in production it is
   * the main guard against SMS pumping (per-IP limits are loose because of CGNAT).
   */
  async verifyWhenEnforced(token: unknown, clientIp: string): Promise<void> {
    if (this.env.CAPTCHA_PROVIDER === 'none') return;
    await this.verify(token, clientIp);
  }

  async verify(token: unknown, clientIp: string): Promise<void> {
    if (typeof token !== 'string' || !token.trim() || token.length > 4096) throw required();
    if (this.env.CAPTCHA_PROVIDER === 'none') return;

    let success = false;
    try {
      const response = await fetch(SITEVERIFY_URL, {
        method: 'POST',
        body: new URLSearchParams({
          secret: this.env.TURNSTILE_SECRET_KEY ?? '',
          response: token,
          remoteip: clientIp,
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const result = (await response.json()) as { success?: boolean; 'error-codes'?: string[] };
      success = result.success === true;
      if (!success) this.logger.warn({ errors: result['error-codes'] }, 'Captcha rejected');
    } catch (error) {
      // Cloudflare unreachable: fail closed (the client can retry).
      this.logger.warn(`Captcha verification unavailable: ${(error as Error).message}`);
    }
    if (!success) throw failed();
  }
}

@Global()
@Module({ providers: [CaptchaService], exports: [CaptchaService] })
export class CaptchaModule {}
