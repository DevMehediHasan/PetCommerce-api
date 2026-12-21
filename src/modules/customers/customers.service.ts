import { Injectable } from '@nestjs/common';

import type { User } from '../../contract/types/index.js';
import { AppException } from '../../core/errors/app-exception.js';
import { ErrorCode } from '../../core/errors/error-codes.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { type Clock, InjectClock } from '../../core/time/clock.js';
import { Prisma, type User as UserRow } from '../../generated/prisma/client.js';
import { toUser } from './customer-user.js';

export const phoneTaken = (message: string) =>
  new AppException(409, ErrorCode.PHONE_TAKEN, message);
export const emailTaken = () =>
  new AppException(409, ErrorCode.EMAIL_TAKEN, 'This email is already used by another account.', {
    fieldErrors: { email: ['Already in use'] },
  });

const isUniqueViolation = (error: unknown) =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';

/** The users table. Other modules go through this service. */
@Injectable()
export class CustomersService {
  constructor(
    private readonly prisma: PrismaService,
    @InjectClock() private readonly clock: Clock,
  ) {}

  findByPhone(phone: string): Promise<UserRow | null> {
    return this.prisma.user.findUnique({ where: { phone } });
  }

  findByEmail(email: string): Promise<UserRow | null> {
    return this.prisma.user.findUnique({ where: { email } });
  }

  findById(id: string): Promise<UserRow | null> {
    return this.prisma.user.findUnique({ where: { id } });
  }

  async emailInUse(email: string, exceptUserId?: string): Promise<boolean> {
    const user = await this.findByEmail(email);
    return user !== null && user.id !== exceptUserId;
  }

  /** New account; its phone is OTP-verified by the caller. */
  async create(input: {
    name: string;
    phone: string;
    email: string | null;
    passwordHash: string | null;
  }): Promise<UserRow> {
    try {
      return await this.prisma.user.create({
        data: { ...input, phoneVerifiedAt: this.clock.now() },
      });
    } catch (error) {
      // Lost a race with a parallel registration.
      if (isUniqueViolation(error)) {
        if (input.email && (await this.emailInUse(input.email))) throw emailTaken();
        throw phoneTaken('An account with this mobile number already exists. Log in instead.');
      }
      throw error;
    }
  }

  async markPhoneVerified(user: UserRow): Promise<UserRow> {
    if (user.phoneVerifiedAt) return user;
    return this.prisma.user.update({
      where: { id: user.id },
      data: { phoneVerifiedAt: this.clock.now() },
    });
  }

  async recordLogin(userId: string): Promise<void> {
    await this.prisma.user.update({
      where: { id: userId },
      data: { lastLoginAt: this.clock.now() },
    });
  }

  async updateProfile(
    userId: string,
    input: { name: string; email: string | null },
  ): Promise<User> {
    if (input.email && (await this.emailInUse(input.email, userId))) throw emailTaken();
    try {
      return toUser(await this.prisma.user.update({ where: { id: userId }, data: input }));
    } catch (error) {
      if (isUniqueViolation(error)) throw emailTaken();
      throw error;
    }
  }

  async changePhone(userId: string, phone: string): Promise<User> {
    try {
      return toUser(
        await this.prisma.user.update({
          where: { id: userId },
          data: { phone, phoneVerifiedAt: this.clock.now() },
        }),
      );
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw phoneTaken('This mobile number is used by another account.');
      }
      throw error;
    }
  }

  async setPasswordHash(userId: string, passwordHash: string): Promise<User> {
    return toUser(await this.prisma.user.update({ where: { id: userId }, data: { passwordHash } }));
  }
}
