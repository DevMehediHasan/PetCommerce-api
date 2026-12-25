import { Module } from '@nestjs/common';

import { AdminModule } from '../admin/admin.module.js';
import { AdminSettingsController } from './admin/admin-settings.controller.js';
import { AdminSettingsService } from './admin/admin-settings.service.js';
import { SettingsController } from './settings.controller.js';
import { SettingsService } from './settings.service.js';

@Module({
  imports: [AdminModule],
  controllers: [SettingsController, AdminSettingsController],
  providers: [SettingsService, AdminSettingsService],
  exports: [SettingsService],
})
export class SettingsModule {}
