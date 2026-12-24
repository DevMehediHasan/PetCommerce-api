import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';

import { AuditLogModule } from '../audit-log/audit-log.module.js';
import { AdminAuthController } from './admin-auth.controller.js';
import { AdminAuthGuard } from './admin-auth.guard.js';
import { AdminAuthService } from './admin-auth.service.js';
import { AdminSessionService } from './admin-session.service.js';
import { AdminUsersController } from './admin-users.controller.js';
import { AdminUsersService } from './admin-users.service.js';

/**
 * Admin authentication (password + mandatory TOTP), sessions, RBAC and admin users. The guard
 * is global but only acts on `admin/*` controllers; it runs after the rate-limit and CSRF guards
 * (SecurityModule registers those first).
 */
@Module({
  imports: [AuditLogModule],
  controllers: [AdminAuthController, AdminUsersController],
  providers: [
    AdminSessionService,
    AdminAuthService,
    AdminUsersService,
    { provide: APP_GUARD, useClass: AdminAuthGuard },
  ],
  exports: [AdminSessionService, AuditLogModule],
})
export class AdminModule {}
