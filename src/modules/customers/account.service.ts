import { Injectable, Logger } from '@nestjs/common';

import type { User } from '../../contract/types/index.js';
import { AppException } from '../../core/errors/app-exception.js';
import { ErrorCode } from '../../core/errors/error-codes.js';
import { RateLimitService } from '../../core/rate-limit/rate-limit.service.js';
import { serviceUnavailable } from '../../core/rate-limit/rate-limit.guard.js';
import { OrderClaimsService } from '../orders/order-claims.service.js';
import { OtpService } from '../otp/otp.service.js';
import type { CurrentSession } from '../session/customer-auth.guard.js';
import { SessionService } from '../session/session.service.js';
import { CustomersService, phoneTaken } from './customers.service.js';
import { hashPassword, verifyPassword } from './passwords.js';

/** Current-password guesses per account (a stolen session must not brute-force it). */
const PASSWORD_CHECK_LIMIT = { name: 'password-check', limit: 10, windowSeconds: 15 * 60 };

/** PATCH /me, PUT /me/phone, PUT /me/password (frontend mock: account.ts). */
@Injectable()
export class AccountService {
  private readonly logger = new Logger(AccountService.name);

  constructor(
    private readonly customers: CustomersService,
    private readonly otp: OtpService,
    private readonly sessions: SessionService,
    private readonly claims: OrderClaimsService,
    private readonly limits: RateLimitService,
  ) {}

  async updateProfile(
    current: CurrentSession,
    input: { name: string; email: string | null },
  ): Promise<User> {
    const user = await this.customers.updateProfile(current.user.id, input);
    await this.sessions.refreshUser(user.id);
    return user;
  }

  async changePhone(
    current: CurrentSession,
    input: { phone: string; phoneVerificationToken: string },
  ): Promise<User> {
    if (input.phone === current.user.phone) {
      throw new AppException(409, ErrorCode.SAME_PHONE, 'This is already your number.');
    }
    // Prove the new phone first, so PHONE_TAKEN can't be used to probe numbers.
    await this.otp.assertVerified(input.phoneVerificationToken, 'phone_change', input.phone);
    if (await this.customers.findByPhone(input.phone)) {
      throw phoneTaken('This mobile number is used by another account.');
    }
    await this.otp.consume(input.phoneVerificationToken, 'phone_change', input.phone);
    const user = await this.customers.changePhone(current.user.id, input.phone);
    await this.claims.claimGuestOrders(user.id, user.phone);
    await this.sessions.revokeOthers(user.id, current.sessionId);
    await this.sessions.refreshUser(user.id);
    return user;
  }

  async setPassword(
    current: CurrentSession,
    input: { currentPassword?: string; newPassword: string },
  ): Promise<User> {
    const row = await this.customers.findById(current.user.id);
    if (!row) throw new Error('Session user vanished');
    if (row.passwordHash) {
      let allowed: boolean;
      try {
        allowed = (
          await this.limits.hit(
            PASSWORD_CHECK_LIMIT.name,
            row.id,
            PASSWORD_CHECK_LIMIT.limit,
            PASSWORD_CHECK_LIMIT.windowSeconds,
          )
        ).allowed;
      } catch (error) {
        this.logger.warn(`Password check limit unavailable: ${(error as Error).message}`);
        throw serviceUnavailable();
      }
      if (!allowed) {
        throw new AppException(
          429,
          ErrorCode.RATE_LIMITED,
          'Too many requests. Please try again in a moment.',
        );
      }
      if (!(await verifyPassword(row.passwordHash, input.currentPassword ?? ''))) {
        throw new AppException(
          403,
          ErrorCode.WRONG_PASSWORD,
          'Your current password is incorrect.',
          {
            fieldErrors: { currentPassword: ['Incorrect password'] },
          },
        );
      }
    }
    const user = await this.customers.setPasswordHash(
      row.id,
      await hashPassword(input.newPassword),
    );
    await this.sessions.revokeOthers(user.id, current.sessionId);
    await this.sessions.refreshUser(user.id);
    return user;
  }
}
