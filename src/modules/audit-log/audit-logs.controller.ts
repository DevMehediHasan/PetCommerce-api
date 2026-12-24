import { Controller, Get, Query } from '@nestjs/common';
import { z } from 'zod';

import type { Paginated } from '../../contract/types/index.js';
import { pageRequest } from '../../core/http/pagination.js';
import { queryInt, queryText, uuidItem } from '../../core/http/query-params.js';
import { RequirePermission } from '../admin/admin-access.js';
import { AuditService, type AuditLogView } from './audit.service.js';

const isoDate = queryText(40).pipe(
  z
    .string()
    .refine((value) => !Number.isNaN(Date.parse(value)), { error: 'Must be an ISO date' })
    .transform((value) => new Date(value))
    .optional(),
);

const listSchema = z.object({
  adminUserId: z.preprocess((v) => (v === '' ? undefined : v), uuidItem.optional()),
  action: queryText(80),
  entityType: queryText(60),
  entityId: queryText(80),
  from: isoDate,
  to: isoDate,
  page: queryInt({ min: 1 }),
  pageSize: queryInt({ min: 1 }),
});

@Controller('admin/audit-logs')
export class AuditLogsController {
  constructor(private readonly audit: AuditService) {}

  @Get()
  @RequirePermission('audit_logs.read')
  list(
    @Query({ schema: listSchema }) query: z.output<typeof listSchema>,
  ): Promise<Paginated<AuditLogView>> {
    const { page, pageSize, ...filters } = query;
    return this.audit.list(
      filters,
      pageRequest(page, pageSize, { pageSize: 50, maxPageSize: 200 }),
    );
  }
}
