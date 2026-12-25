import { Body, Controller, Get, Param, Patch, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';

import { pageRequest } from '../../../core/http/pagination.js';
import { queryEnum, queryInt, queryText, uuidItem } from '../../../core/http/query-params.js';
import { CurrentAdmin, RequirePermission } from '../../admin/admin-access.js';
import { type AdminPrincipal, AdminSessionService } from '../../admin/admin-session.service.js';
import { AdminContactService, updateMessageSchema } from './admin-contact.service.js';

const optionalDate = z.preprocess(
  (v) => (v === '' ? undefined : v),
  z.iso.date({ error: 'Use YYYY-MM-DD' }).optional(),
);
const listQuery = z.object({
  status: queryEnum(['open', 'resolved', 'spam'] as const),
  subject: queryEnum(['order', 'product', 'delivery', 'return', 'partnership', 'other'] as const),
  q: queryText(120),
  from: optionalDate,
  to: optionalDate,
  page: queryInt({ min: 1 }),
  pageSize: queryInt({ min: 1 }),
});

@Controller('admin/contact-messages')
export class AdminContactController {
  constructor(
    private readonly messages: AdminContactService,
    private readonly sessions: AdminSessionService,
  ) {}

  /** q = ticket id, email or phone (exact). Phone/email masked, message cut to 200. */
  @Get()
  @RequirePermission('support.read')
  list(@Query({ schema: listQuery }) query: z.output<typeof listQuery>) {
    const { page, pageSize, q, ...filters } = query;
    return this.messages.list(
      { ...filters, q: q || undefined },
      pageRequest(page, pageSize, { pageSize: 20, maxPageSize: 100 }),
    );
  }

  @Get(':id')
  @RequirePermission('support.read')
  get(@Param('id', { schema: uuidItem }) id: string) {
    return this.messages.get(id);
  }

  @Patch(':id')
  @RequirePermission('support.write')
  update(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Body({ schema: updateMessageSchema }) body: z.output<typeof updateMessageSchema>,
    @Req() request: Request,
  ) {
    return this.messages.update(admin, this.sessions.actor(request, admin.adminId), id, body);
  }
}
