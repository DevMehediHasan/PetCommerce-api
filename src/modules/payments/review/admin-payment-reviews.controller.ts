import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';

import { pageRequest } from '../../../core/http/pagination.js';
import { queryEnum, queryFlag, queryInt, uuidItem } from '../../../core/http/query-params.js';
import { CurrentAdmin, RequirePermission, RequireReauth } from '../../admin/admin-access.js';
import { type AdminPrincipal, AdminSessionService } from '../../admin/admin-session.service.js';
import { PaymentReviewService, resolveReviewSchema } from './payment-review.service.js';

const listQuery = z.object({
  resolved: queryFlag(),
  reason: queryEnum(['txn_conflict', 'currency_mismatch', 'session_mismatch'] as const),
  page: queryInt({ min: 1 }),
  pageSize: queryInt({ min: 1 }),
});

/** Payments that need a manual review (payments.review_reason). */
@Controller('admin/payments')
export class AdminPaymentReviewsController {
  constructor(
    private readonly reviews: PaymentReviewService,
    private readonly sessions: AdminSessionService,
  ) {}

  @Get('reviews')
  @RequirePermission('orders.read')
  list(@Query({ schema: listQuery }) query: z.output<typeof listQuery>) {
    const { page, pageSize, ...filters } = query;
    return this.reviews.list(
      filters,
      pageRequest(page, pageSize, { pageSize: 20, maxPageSize: 100 }),
    );
  }

  @Post(':id/review/resolve')
  @HttpCode(200)
  @RequirePermission('payments.review')
  @RequireReauth()
  resolve(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Body({ schema: resolveReviewSchema }) body: z.output<typeof resolveReviewSchema>,
    @Req() request: Request,
  ) {
    return this.reviews.resolve(admin, this.sessions.actor(request, admin.adminId), id, body);
  }
}
