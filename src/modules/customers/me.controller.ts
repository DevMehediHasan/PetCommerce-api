import { Body, Controller, Patch, Put, UseGuards } from '@nestjs/common';
import { z } from 'zod';

import type { User } from '../../contract/types/index.js';
import {
  bdPhoneSchema,
  emailSchema,
  passwordSchema,
  personNameSchema,
  verificationTokenSchema,
} from '../../contract/validation.js';
import {
  CurrentCustomer,
  CustomerAuthGuard,
  type CurrentSession,
} from '../session/customer-auth.guard.js';
import { AccountService } from './account.service.js';

const profileSchema = z.object({
  name: personNameSchema,
  email: z.union([z.literal(''), z.null(), emailSchema]).transform((v) => v || null),
});
const phoneSchema = z.object({
  phone: bdPhoneSchema,
  phoneVerificationToken: verificationTokenSchema,
});
const passwordChangeSchema = z.object({
  currentPassword: z.string().max(128).optional(),
  newPassword: passwordSchema,
});

@Controller('me')
@UseGuards(CustomerAuthGuard)
export class MeController {
  constructor(private readonly account: AccountService) {}

  @Patch()
  updateProfile(
    @CurrentCustomer() current: CurrentSession,
    @Body({ schema: profileSchema }) body: z.output<typeof profileSchema>,
  ): Promise<User> {
    return this.account.updateProfile(current, body);
  }

  @Put('phone')
  changePhone(
    @CurrentCustomer() current: CurrentSession,
    @Body({ schema: phoneSchema }) body: z.output<typeof phoneSchema>,
  ): Promise<User> {
    return this.account.changePhone(current, body);
  }

  @Put('password')
  setPassword(
    @CurrentCustomer() current: CurrentSession,
    @Body({ schema: passwordChangeSchema }) body: z.output<typeof passwordChangeSchema>,
  ): Promise<User> {
    return this.account.setPassword(current, body);
  }
}
