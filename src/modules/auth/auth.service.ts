import { Injectable, Logger } from '@nestjs/common';
import type { Request, Response } from 'express';
import type { Redis } from 'ioredis';

import type { Session } from '../../contract/types/index.js';
import { InjectEnv } from '../../core/config/config.module.js';
import type { Env } from '../../core/config/env.js';
import { CaptchaService } from '../../core/captcha/captcha.service.js';
import { AppException } from '../../core/errors/app-exception.js';
import { ErrorCode } from '../../core/errors/error-codes.js';
import { clientIp } from '../../core/http/client-ip.js';
import { serviceUnavailable } from '../../core/rate-limit/rate-limit.guard.js';
import { InjectRedis } from '../../core/redis/redis.module.js';
import { pepperedHash } from '../../core/security/hashing.js';
import type { User as UserRow } from '../../generated/prisma/client.js';
import { toUser } from '../customers/customer-user.js';
import { CustomersService, emailTaken, phoneTaken } from '../customers/customers.service.js';
import { hashPassword, verifyPassword } from '../customers/passwords.js';
import { OrderClaimsService } from '../orders/order-claims.service.js';
import { OtpService } from '../otp/otp.service.js';
import { SessionService } from '../session/session.service.js';

/** Failed password logins per email (frontend mock: 5 per 15 minutes). */
export const LOGIN_LOCKOUT = { failures: 5, windowSeconds: 15 * 60 } as const;

const accountDisabled = () =>
  new AppException(
    403,
    ErrorCode.ACCOUNT_DISABLED,
    'This account has been disabled. Please contact support.',
  );

/**
 * Register, log in (phone OTP or email + password), log out. Every login starts a NEW session
 * and revokes the one the request came with (no session fixation). ACCOUNT_DISABLED is only
 * revealed after the phone/password was proven.
 */
@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly customers: CustomersService,
    private readonly otp: OtpService,
    private readonly sessions: SessionService,
    private readonly claims: OrderClaimsService,
    private readonly captcha: CaptchaService,
    @InjectRedis() private readonly redis: Redis,
    @InjectEnv() private readonly env: Env,
  ) {}

  async register(
    input: {
      name: string;
      phone: string;
      phoneVerificationToken: string;
      email?: string;
      password?: string;
    },
    request: Request,
    response: Response,
  ): Promise<Session> {
    // The phone is proven before anything about existing accounts is revealed.
    await this.otp.assertVerified(input.phoneVerificationToken, 'register', input.phone);
    if (await this.customers.findByPhone(input.phone)) {
      throw phoneTaken('An account with this mobile number already exists. Log in instead.');
    }
    if (input.email && (await this.customers.emailInUse(input.email))) throw emailTaken();
    await this.otp.consume(input.phoneVerificationToken, 'register', input.phone);
    const user = await this.customers.create({
      name: input.name,
      phone: input.phone,
      email: input.email ?? null,
      passwordHash: input.password ? await hashPassword(input.password) : null,
    });
    return this.startSession(user, request, response);
  }

  async loginWithOtp(
    input: { phone: string; phoneVerificationToken: string },
    request: Request,
    response: Response,
  ): Promise<Session> {
    await this.otp.consume(input.phoneVerificationToken, 'login', input.phone);
    // Only reachable with a valid OTP for this phone: does not help enumerate accounts.
    const user = await this.customers.findByPhone(input.phone);
    if (!user) {
      throw new AppException(
        404,
        ErrorCode.ACCOUNT_NOT_FOUND,
        'There is no account with this mobile number yet.',
      );
    }
    if (user.status !== 'active') throw accountDisabled();
    return this.startSession(await this.customers.markPhoneVerified(user), request, response);
  }

  async loginWithPassword(
    input: { email: string; password: string; captchaToken?: string },
    request: Request,
    response: Response,
  ): Promise<Session> {
    await this.captcha.verify(input.captchaToken, clientIp(request, this.env.TRUST_CLOUDFLARE));

    const failKey = `login-fail:${pepperedHash(this.env.HASH_PEPPER, input.email)}`;
    const failures = Number(await this.lockoutStore(() => this.redis.get(failKey))) || 0;
    if (failures >= LOGIN_LOCKOUT.failures) {
      throw new AppException(
        429,
        ErrorCode.TOO_MANY_LOGIN_ATTEMPTS,
        'Too many failed attempts. Try again in 15 minutes or log in with your phone.',
      );
    }

    const user = await this.customers.findByEmail(input.email);
    // Same answer (and argon2 work) for "no such email", "no password" and "wrong password".
    if (!(await verifyPassword(user?.passwordHash ?? null, input.password)) || !user) {
      await this.lockoutStore(async () => {
        const count = await this.redis.incr(failKey);
        if (count === 1) await this.redis.expire(failKey, LOGIN_LOCKOUT.windowSeconds);
      });
      throw new AppException(401, ErrorCode.INVALID_CREDENTIALS, 'Email or password is incorrect.');
    }
    if (user.status !== 'active') throw accountDisabled();
    await this.lockoutStore(() => this.redis.del(failKey));
    return this.startSession(user, request, response);
  }

  async logout(request: Request, response: Response): Promise<void> {
    const token = this.sessions.readToken(request);
    if (token) await this.sessions.revokeToken(token);
    this.sessions.clearCookie(response);
  }

  /** Lockout counters are security-critical: Redis down → 503 (fail closed). */
  private async lockoutStore<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      this.logger.warn(`Login lockout store unavailable: ${(error as Error).message}`);
      throw serviceUnavailable();
    }
  }

  private async startSession(
    user: UserRow,
    request: Request,
    response: Response,
  ): Promise<Session> {
    const previous = this.sessions.readToken(request);
    if (previous) await this.sessions.revokeToken(previous);
    const { token, expiresAt } = await this.sessions.create(user.id, request);
    this.sessions.setCookie(response, token, expiresAt);
    // Every account's phone is OTP-proven: its earlier guest orders become the account's.
    await this.claims.claimGuestOrders(user.id, user.phone);
    await this.customers.recordLogin(user.id);
    return { user: toUser(user), expiresAt: expiresAt.toISOString() };
  }
}
