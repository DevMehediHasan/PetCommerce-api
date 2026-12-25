import { Body, Controller, Get, Param, Put, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';

import { CurrentAdmin, RequirePermission, RequireReauth } from '../../admin/admin-access.js';
import { type AdminPrincipal, AdminSessionService } from '../../admin/admin-session.service.js';
import { AdminSettingsService, saveSettingSchema } from './admin-settings.service.js';

@Controller('admin/settings')
export class AdminSettingsController {
  constructor(
    private readonly settings: AdminSettingsService,
    private readonly sessions: AdminSessionService,
  ) {}

  /** Every key with its version (internal limits included). */
  @Get()
  @RequirePermission('settings.read')
  list() {
    return this.settings.list();
  }

  /** Whole value of one key (strict schema; money in poisha). Unknown key → 422. */
  @Put(':key')
  @RequirePermission('settings.write')
  @RequireReauth()
  save(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('key', { schema: z.string().max(40) }) key: string,
    @Body({ schema: saveSettingSchema }) body: z.output<typeof saveSettingSchema>,
    @Req() request: Request,
  ) {
    return this.settings.save(admin, this.sessions.actor(request, admin.adminId), key, body);
  }
}
