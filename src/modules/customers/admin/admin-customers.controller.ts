import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';

import { pageRequest } from '../../../core/http/pagination.js';
import { queryEnum, queryInt, queryText, uuidItem } from '../../../core/http/query-params.js';
import { CurrentAdmin, RequirePermission } from '../../admin/admin-access.js';
import { type AdminPrincipal, AdminSessionService } from '../../admin/admin-session.service.js';
import { AdminCustomersService, blockSchema } from './admin-customers.service.js';

const optionalDate = z.preprocess(
  (v) => (v === '' ? undefined : v),
  z.iso.date({ error: 'Use YYYY-MM-DD' }).optional(),
);
const listQuery = z.object({
  q: queryText(80),
  status: queryEnum(['active', 'blocked'] as const),
  from: optionalDate,
  to: optionalDate,
  page: queryInt({ min: 1 }),
  pageSize: queryInt({ min: 1 }),
});
const pageQuery = z.object({ page: queryInt({ min: 1 }), pageSize: queryInt({ min: 1 }) });

@Controller('admin/customers')
export class AdminCustomersController {
  constructor(
    private readonly customers: AdminCustomersService,
    private readonly sessions: AdminSessionService,
  ) {}

  /** q = name, email or phone (part). Phones and emails masked. */
  @Get()
  @RequirePermission('customers.read')
  list(@Query({ schema: listQuery }) query: z.output<typeof listQuery>) {
    const { page, pageSize, q, ...filters } = query;
    return this.customers.list(
      { ...filters, q: q || undefined },
      pageRequest(page, pageSize, { pageSize: 20, maxPageSize: 100 }),
    );
  }

  @Get(':id')
  @RequirePermission('customers.read')
  get(@Param('id', { schema: uuidItem }) id: string) {
    return this.customers.get(id);
  }

  /** customers.read + orders.read. */
  @Get(':id/orders')
  @RequirePermission('customers.read')
  orders(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Query({ schema: pageQuery }) query: z.output<typeof pageQuery>,
  ) {
    return this.customers.orders(
      admin,
      id,
      pageRequest(query.page, query.pageSize, { pageSize: 20, maxPageSize: 100 }),
    );
  }

  @Post(':id/block')
  @HttpCode(200)
  @RequirePermission('customers.update')
  block(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Body({ schema: blockSchema }) body: z.output<typeof blockSchema>,
    @Req() request: Request,
  ) {
    return this.customers.block(this.sessions.actor(request, admin.adminId), id, body);
  }

  @Post(':id/unblock')
  @HttpCode(200)
  @RequirePermission('customers.update')
  unblock(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Body({ schema: blockSchema }) body: z.output<typeof blockSchema>,
    @Req() request: Request,
  ) {
    return this.customers.unblock(this.sessions.actor(request, admin.adminId), id, body);
  }
}
