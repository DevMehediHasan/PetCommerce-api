import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';

import { pageRequest } from '../../../core/http/pagination.js';
import { queryEnum, queryFlag, queryInt, uuidItem } from '../../../core/http/query-params.js';
import { CurrentAdmin, RequirePermission } from '../../admin/admin-access.js';
import { type AdminPrincipal, AdminSessionService } from '../../admin/admin-session.service.js';
import { AdminReviewsService, bulkSchema, moderateSchema } from './admin-reviews.service.js';

const optionalUuid = z.preprocess((v) => (v === '' ? undefined : v), uuidItem.optional());
const listQuery = z.object({
  status: queryEnum(['pending', 'approved', 'rejected'] as const),
  productId: optionalUuid,
  rating: queryInt({ min: 1, max: 5 }),
  verified: queryFlag(),
  page: queryInt({ min: 1 }),
  pageSize: queryInt({ min: 1 }),
});

@Controller('admin/reviews')
export class AdminReviewsController {
  constructor(
    private readonly reviews: AdminReviewsService,
    private readonly sessions: AdminSessionService,
  ) {}

  @Get()
  @RequirePermission('reviews.moderate')
  list(@Query({ schema: listQuery }) query: z.output<typeof listQuery>) {
    const { page, pageSize, ...filters } = query;
    return this.reviews.list(
      filters,
      pageRequest(page, pageSize, { pageSize: 20, maxPageSize: 100 }),
    );
  }

  @Get(':id')
  @RequirePermission('reviews.moderate')
  get(@Param('id', { schema: uuidItem }) id: string) {
    return this.reviews.get(id);
  }

  /** Up to 50 reviews; one result per id (others are kept when one fails). */
  @Post('bulk')
  @HttpCode(200)
  @RequirePermission('reviews.moderate')
  bulk(
    @CurrentAdmin() admin: AdminPrincipal,
    @Body({ schema: bulkSchema }) body: z.output<typeof bulkSchema>,
    @Req() request: Request,
  ) {
    return this.reviews.bulk(admin, this.sessions.actor(request, admin.adminId), body);
  }

  @Post(':id/approve')
  @HttpCode(200)
  @RequirePermission('reviews.moderate')
  approve(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Body({ schema: moderateSchema }) body: z.output<typeof moderateSchema>,
    @Req() request: Request,
  ) {
    return this.reviews.moderate(
      admin,
      this.sessions.actor(request, admin.adminId),
      id,
      'approve',
      body,
    );
  }

  @Post(':id/reject')
  @HttpCode(200)
  @RequirePermission('reviews.moderate')
  reject(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Body({ schema: moderateSchema }) body: z.output<typeof moderateSchema>,
    @Req() request: Request,
  ) {
    return this.reviews.moderate(
      admin,
      this.sessions.actor(request, admin.adminId),
      id,
      'reject',
      body,
    );
  }
}
