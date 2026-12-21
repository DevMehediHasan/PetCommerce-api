import { randomInt } from 'node:crypto';

import { Injectable, Logger } from '@nestjs/common';
import type { Redis } from 'ioredis';

import type { OtpPurpose, OtpRequestResult, OtpVerifyResult } from '../../contract/types/index.js';
import { InjectEnv } from '../../core/config/config.module.js';
import type { Env } from '../../core/config/env.js';
import { AppException } from '../../core/errors/app-exception.js';
import { ErrorCode } from '../../core/errors/error-codes.js';
import { serviceUnavailable } from '../../core/rate-limit/rate-limit.guard.js';
import { InjectRedis } from '../../core/redis/redis.module.js';
import { digestsEqual, pepperedHash, randomToken, sha256Hex } from '../../core/security/hashing.js';
import { dhakaDate } from '../../core/time/dhaka.js';
import { type Clock, InjectClock } from '../../core/time/clock.js';
import { OTP } from './otp.constants.js';
import { SmsProvider } from './sms.provider.js';

const HOUR_MS = 3_600_000;

/**
 * Reserves a send for phone + purpose atomically: the resend wait (only while the last code is
 * unused), the hourly cap, then stores the new code's HMAC with a fresh attempt counter.
 * → {0} sent | {1, retryAfterMs} too soon | {2, retryAfterMs} hourly cap.
 */
const REQUEST_SCRIPT = `
local now = tonumber(ARGV[1])
local resendMs = tonumber(ARGV[2])
local maxSends = tonumber(ARGV[3])
local hourMs = tonumber(ARGV[4])
local r = redis.call('HMGET', KEYS[1], 'sentAt', 'sends', 'windowStart', 'attempts')
local sentAt = tonumber(r[1])
local sends = tonumber(r[2]) or 0
local windowStart = tonumber(r[3])
local attempts = tonumber(r[4]) or -1
if sentAt and attempts >= 0 and now - sentAt < resendMs then
  return {1, resendMs - (now - sentAt)}
end
local inWindow = windowStart and (now - windowStart < hourMs)
if inWindow and sends >= maxSends then
  return {2, windowStart + hourMs - now}
end
if inWindow then sends = sends + 1 else sends = 1; windowStart = now end
redis.call('HSET', KEYS[1], 'hmac', ARGV[5], 'sentAt', now, 'expiresAt', ARGV[6],
  'attempts', 0, 'sends', sends, 'windowStart', windowStart)
redis.call('PEXPIRE', KEYS[1], math.max(windowStart + hourMs - now, tonumber(ARGV[7])))
return {0, 0}
`;

/**
 * Counts one attempt BEFORE the comparison, so parallel guesses can never exceed the limit.
 * → {1} not requested / used | {2} expired | {3} locked | {0, hmac, attempts}.
 */
const VERIFY_SCRIPT = `
local r = redis.call('HMGET', KEYS[1], 'hmac', 'expiresAt', 'attempts')
local attempts = tonumber(r[3])
if not r[1] or not attempts or attempts < 0 then return {1} end
if tonumber(ARGV[1]) > tonumber(r[2]) then return {2} end
if attempts >= tonumber(ARGV[2]) then return {3} end
attempts = redis.call('HINCRBY', KEYS[1], 'attempts', 1)
return {0, r[1], attempts}
`;

const otpKey = (purpose: OtpPurpose, phone: string) => `otp:${purpose}:${phone}`;
const verificationKey = (token: string) => `otp:pv:${sha256Hex(token)}`;
const dailyKey = (date: string) => `otp:sms-daily:${date}`;

const fail = (status: number, code: string, message: string, details?: Record<string, unknown>) =>
  new AppException(status, code, message, details);

const phoneNotVerified = () =>
  fail(403, ErrorCode.PHONE_NOT_VERIFIED, 'Please verify your phone number to continue.');

/**
 * Phone OTP: codes and verification tokens live in Redis only (HMAC with HASH_PEPPER, never the
 * code itself). 5 min expiry, 5 wrong attempts per code, 60 s resend wait, 5 codes per phone and
 * purpose per hour, and a shop-wide daily SMS cap. Redis down → 503 (fail closed).
 */
@Injectable()
export class OtpService {
  private readonly logger = new Logger(OtpService.name);

  constructor(
    @InjectRedis() private readonly redis: Redis,
    @InjectEnv() private readonly env: Env,
    @InjectClock() private readonly clock: Clock,
    private readonly sms: SmsProvider,
  ) {}

  private hash(purpose: OtpPurpose, phone: string, code: string): string {
    return pepperedHash(this.env.HASH_PEPPER, `${purpose}|${phone}|${code}`);
  }

  private newCode(): string {
    return this.env.OTP_DEV_FIXED_CODE ?? String(randomInt(0, 1_000_000)).padStart(6, '0');
  }

  /** Redis errors become 503; business errors pass through. */
  private async guarded<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof AppException) throw error;
      this.logger.warn(`OTP store unavailable: ${(error as Error).message}`);
      throw serviceUnavailable();
    }
  }

  async request(phone: string, purpose: OtpPurpose): Promise<OtpRequestResult> {
    return this.guarded(async () => {
      const now = this.clock.now().getTime();
      const code = this.newCode();
      const expiresAt = now + OTP.ttlSeconds * 1000;
      const key = otpKey(purpose, phone);
      const [status, retryMs] = (await this.redis.eval(
        REQUEST_SCRIPT,
        1,
        key,
        now,
        OTP.resendSeconds * 1000,
        OTP.maxSendsPerHour,
        HOUR_MS,
        this.hash(purpose, phone, code),
        expiresAt,
        OTP.ttlSeconds * 1000,
      )) as [number, number];

      const retryAfterSeconds = Math.max(1, Math.ceil(retryMs / 1000));
      if (status === 1) {
        throw fail(
          429,
          ErrorCode.OTP_RESEND_TOO_SOON,
          `Please wait ${retryAfterSeconds}s before resending.`,
          { retryAfterSeconds },
        );
      }
      if (status === 2) {
        throw fail(
          429,
          ErrorCode.OTP_TOO_MANY_REQUESTS,
          'Too many codes requested for this number. Please try again later.',
          { retryAfterSeconds },
        );
      }

      await this.countDailySms(key, now);
      try {
        await this.sms.send(
          phone,
          `${code} is your verification code. It expires in 5 minutes. Never share it.`,
        );
      } catch (error) {
        await this.markUnsent(key);
        this.logger.error(`SMS send failed: ${(error as Error).message}`);
        throw serviceUnavailable();
      }

      return {
        phone,
        expiresAt: new Date(expiresAt).toISOString(),
        resendAfterSeconds: OTP.resendSeconds,
        maxAttempts: OTP.maxAttempts,
      };
    });
  }

  /** SMS-pumping guard: a shop-wide cap per Bangladesh calendar day. */
  private async countDailySms(key: string, now: number): Promise<void> {
    const counter = dailyKey(dhakaDate(new Date(now)));
    const count = await this.redis.incr(counter);
    if (count === 1) await this.redis.expire(counter, 2 * 24 * 3600);
    if (count > this.env.SMS_DAILY_CAP) {
      await this.markUnsent(key);
      this.logger.warn(
        { cap: this.env.SMS_DAILY_CAP, count },
        'Daily SMS cap reached: OTP requests are refused until midnight (Asia/Dhaka)',
      );
      throw serviceUnavailable();
    }
  }

  /** The reserved code was never delivered: it cannot be verified and may be re-sent at once. */
  private async markUnsent(key: string): Promise<void> {
    await this.redis.hset(key, 'attempts', -1);
  }

  async verify(phone: string, purpose: OtpPurpose, code: string): Promise<OtpVerifyResult> {
    return this.guarded(async () => {
      const key = otpKey(purpose, phone);
      const result = (await this.redis.eval(
        VERIFY_SCRIPT,
        1,
        key,
        this.clock.now().getTime(),
        OTP.maxAttempts,
      )) as [number, string?, number?];
      const [status] = result;
      if (status === 1) {
        throw fail(400, ErrorCode.OTP_NOT_REQUESTED, 'Request a verification code first.');
      }
      if (status === 2) {
        throw fail(410, ErrorCode.OTP_EXPIRED, 'This code has expired. Request a new one.');
      }
      if (status === 3) {
        throw fail(
          429,
          ErrorCode.OTP_TOO_MANY_ATTEMPTS,
          'Too many wrong attempts. Request a new code.',
        );
      }

      const [, storedHmac = '', attempts = OTP.maxAttempts] = result;
      if (!digestsEqual(this.hash(purpose, phone, code), storedHmac)) {
        const attemptsRemaining = OTP.maxAttempts - attempts;
        if (attemptsRemaining <= 0) {
          throw fail(
            429,
            ErrorCode.OTP_TOO_MANY_ATTEMPTS,
            'Too many wrong attempts. Request a new code.',
          );
        }
        throw fail(
          422,
          ErrorCode.OTP_INVALID,
          `Incorrect code. ${attemptsRemaining} ${attemptsRemaining === 1 ? 'attempt' : 'attempts'} left.`,
          { attemptsRemaining },
        );
      }

      // Used up; the send counters stay so the rate limits keep working after a success.
      await this.markUnsent(key);
      const verificationToken = `pv_${randomToken(32)}`;
      await this.redis.set(
        verificationKey(verificationToken),
        `${purpose}:${phone}`,
        'EX',
        OTP.verificationTtlSeconds,
      );
      return { verificationToken };
    });
  }

  /** Checks a verification token WITHOUT using it up (validate first, consume after checks). */
  async assertVerified(token: string, purpose: OtpPurpose, phone: string): Promise<void> {
    const value = await this.guarded(() => this.redis.get(verificationKey(token)));
    if (value !== `${purpose}:${phone}`) throw phoneNotVerified();
  }

  /** Uses up a verification token (single use, atomic). Throws unless it proves phone+purpose. */
  async consume(token: string, purpose: OtpPurpose, phone: string): Promise<void> {
    const value = await this.guarded(() => this.redis.getdel(verificationKey(token)));
    if (value !== `${purpose}:${phone}`) throw phoneNotVerified();
  }
}
