import { Controller, Get, Query } from '@nestjs/common';
import { z } from 'zod';

import { queryEnum, queryText } from '../../core/http/query-params.js';
import { CurrentAdmin, RequirePermission } from '../admin/admin-access.js';
import type { AdminPrincipal } from '../admin/admin-session.service.js';
import { DashboardService, type DashboardView } from './dashboard.service.js';

const dashboardQuery = z.object({
  range: queryEnum(['today', '7d', '30d', 'custom'] as const),
  from: queryText(10),
  to: queryText(10),
});

@Controller('admin/dashboard')
export class DashboardController {
  constructor(private readonly dashboard: DashboardService) {}

  /**
   * ?range=today|7d|30d (default 7d) or range=custom&from=YYYY-MM-DD&to=YYYY-MM-DD (Dhaka days,
   * at most 366). `revenue` and `daily[].netRevenue` are present only with dashboard.revenue.
   * Cached 60 s.
   */
  @Get()
  @RequirePermission('dashboard.read')
  get(
    @CurrentAdmin() admin: AdminPrincipal,
    @Query({ schema: dashboardQuery }) query: z.output<typeof dashboardQuery>,
  ): Promise<DashboardView> {
    const range = this.dashboard.resolveRange(
      query.range ?? '7d',
      query.from || undefined,
      query.to || undefined,
    );
    return this.dashboard.get(range, admin.permissions.has('dashboard.revenue'));
  }
}
