import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';

import { pageRequest } from '../../../core/http/pagination.js';
import { queryEnum, queryFlag, queryInt, uuidItem } from '../../../core/http/query-params.js';
import { CurrentAdmin, RequirePermission, RequireReauth } from '../../admin/admin-access.js';
import { type AdminPrincipal, AdminSessionService } from '../../admin/admin-session.service.js';
import {
  failSchema,
  processSchema,
  RefundProcessingService,
  resolveSchema,
  retrySchema,
} from './refund-processing.service.js';

const optionalDate = z.preprocess(
  (v) => (v === '' ? undefined : v),
  z.iso.date({ error: 'Use YYYY-MM-DD' }).optional(),
);
const optionalUuid = z.preprocess((v) => (v === '' ? undefined : v), uuidItem.optional());
const listQuery = z.object({
  status: queryEnum(['pending', 'processing', 'processed', 'failed'] as const),
  method: queryEnum(['bkash', 'nagad', 'bank', 'card'] as const),
  orderId: optionalUuid,
  from: optionalDate,
  to: optionalDate,
  needsAttention: queryFlag(),
  page: queryInt({ min: 1 }),
  pageSize: queryInt({ min: 1 }),
});

/** Refunds: list (orders.read); every money action needs refunds.process + a fresh re-auth. */
@Controller('admin/refunds')
export class AdminRefundsController {
  constructor(
    private readonly refunds: RefundProcessingService,
    private readonly sessions: AdminSessionService,
  ) {}

  @Get()
  @RequirePermission('orders.read')
  list(@Query({ schema: listQuery }) query: z.output<typeof listQuery>) {
    const { page, pageSize, ...filters } = query;
    return this.refunds.list(
      filters,
      pageRequest(page, pageSize, { pageSize: 20, maxPageSize: 100 }),
    );
  }

  @Get(':id')
  @RequirePermission('orders.read')
  get(@Param('id', { schema: uuidItem }) id: string) {
    return this.refunds.get(id);
  }

  /** pending → gateway (processing → processed/failed) or manual (reference → processed). */
  @Post(':id/process')
  @HttpCode(200)
  @RequirePermission('refunds.process')
  @RequireReauth()
  process(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Body({ schema: processSchema }) body: z.output<typeof processSchema>,
    @Req() request: Request,
  ) {
    return this.refunds.process(admin, this.actor(request, admin), id, body);
  }

  /** processing with an unknown outcome (lease over): processed (reference) or not_refunded. */
  @Post(':id/resolve')
  @HttpCode(200)
  @RequirePermission('refunds.process')
  @RequireReauth()
  resolve(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Body({ schema: resolveSchema }) body: z.output<typeof resolveSchema>,
    @Req() request: Request,
  ) {
    return this.refunds.resolve(admin, this.actor(request, admin), id, body);
  }

  /** failed → pending (a new attempt). */
  @Post(':id/retry')
  @HttpCode(200)
  @RequirePermission('refunds.process')
  @RequireReauth()
  retry(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Body({ schema: retrySchema }) body: z.output<typeof retrySchema>,
    @Req() request: Request,
  ) {
    return this.refunds.retry(admin, this.actor(request, admin), id, body);
  }

  /** pending → failed (queued by mistake). */
  @Post(':id/fail')
  @HttpCode(200)
  @RequirePermission('refunds.process')
  @RequireReauth()
  fail(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Body({ schema: failSchema }) body: z.output<typeof failSchema>,
    @Req() request: Request,
  ) {
    return this.refunds.fail(admin, this.actor(request, admin), id, body);
  }

  private actor(request: Request, admin: AdminPrincipal) {
    return this.sessions.actor(request, admin.adminId);
  }
}
