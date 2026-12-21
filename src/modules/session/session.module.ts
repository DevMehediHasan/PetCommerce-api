import { Module } from '@nestjs/common';

import { CustomerAuthGuard } from './customer-auth.guard.js';
import { SessionService } from './session.service.js';

@Module({
  providers: [SessionService, CustomerAuthGuard],
  exports: [SessionService, CustomerAuthGuard],
})
export class SessionModule {}
