import { Body, Controller, Delete, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';

import { bdPhoneSchema } from '../../../contract/validation.js';
import { pageRequest } from '../../../core/http/pagination.js';
import { queryInt, queryText } from '../../../core/http/query-params.js';
import { CurrentAdmin, RequirePermission } from '../../admin/admin-access.js';
import { type AdminPrincipal, AdminSessionService } from '../../admin/admin-session.service.js';
import { BlockedPhonesService, blockPhoneSchema } from '../blocked-phones.service.js';

const listQuery = z.object({
  q: queryText(20),
  page: queryInt({ min: 1 }),
  pageSize: queryInt({ min: 1 }),
});

/** Phones that may not order cash on delivery (online payment stays open). */
@Controller('admin/blocked-phones')
export class AdminBlockedPhonesController {
  constructor(
    private readonly phones: BlockedPhonesService,
    private readonly sessions: AdminSessionService,
  ) {}

  @Get()
  @RequirePermission('customers.update')
  list(@Query({ schema: listQuery }) query: z.output<typeof listQuery>) {
    return this.phones.list(
      query.q?.replace(/\D/g, '').replace(/^0{0,2}880/, '0') || undefined,
      pageRequest(query.page, query.pageSize, { pageSize: 20, maxPageSize: 100 }),
    );
  }

  /** Any format (+8801…, 8801…, 01…); stored normalized. Blocking twice keeps the first row. */
  @Post()
  @HttpCode(200)
  @RequirePermission('customers.update')
  block(
    @CurrentAdmin() admin: AdminPrincipal,
    @Body({ schema: blockPhoneSchema }) body: z.output<typeof blockPhoneSchema>,
    @Req() request: Request,
  ) {
    return this.phones.block(admin, this.sessions.actor(request, admin.adminId), body);
  }

  @Delete(':phone')
  @HttpCode(204)
  @RequirePermission('customers.update')
  async unblock(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('phone', { schema: bdPhoneSchema }) phone: string,
    @Req() request: Request,
  ) {
    await this.phones.unblock(this.sessions.actor(request, admin.adminId), phone);
  }
}
