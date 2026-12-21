import { Global, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';

import { RateLimitGuard } from '../rate-limit/rate-limit.guard.js';
import { RateLimitService } from '../rate-limit/rate-limit.service.js';
import { CsrfController } from './csrf.controller.js';
import { CsrfGuard } from './csrf.guard.js';

/**
 * Global request guards, in order: rate limit (cheapest rejection first), then CSRF.
 * Auth/permission guards are added per controller by the auth and admin modules.
 */
@Global()
@Module({
  controllers: [CsrfController],
  providers: [
    RateLimitService,
    { provide: APP_GUARD, useClass: RateLimitGuard },
    { provide: APP_GUARD, useClass: CsrfGuard },
  ],
  exports: [RateLimitService],
})
export class SecurityModule {}
