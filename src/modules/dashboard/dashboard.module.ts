import { Module } from '@nestjs/common';

import { AdminModule } from '../admin/admin.module.js';
import { SettingsModule } from '../settings/settings.module.js';
import { DashboardController } from './dashboard.controller.js';
import { DashboardService } from './dashboard.service.js';

/** Read-only reporting over orders, refunds and the staff queues (raw SQL, no writes). */
@Module({
  imports: [AdminModule, SettingsModule],
  controllers: [DashboardController],
  providers: [DashboardService],
})
export class DashboardModule {}
