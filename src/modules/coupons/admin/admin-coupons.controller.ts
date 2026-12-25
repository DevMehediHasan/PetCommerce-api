import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';

import { validationException } from '../../../core/errors/validation.js';
import { pageRequest } from '../../../core/http/pagination.js';
import { queryEnum, queryInt, queryText, uuidItem } from '../../../core/http/query-params.js';
import { CurrentAdmin, RequirePermission } from '../../admin/admin-access.js';
import { type AdminPrincipal, AdminSessionService } from '../../admin/admin-session.service.js';
import {
  AdminCouponsService,
  createCouponSchema,
  updateCouponSchema,
  versionSchema,
} from './admin-coupons.service.js';

const listQuery = z.object({
  q: queryText(32),
  state: queryEnum(['active', 'scheduled', 'expired', 'inactive'] as const),
  page: queryInt({ min: 1 }),
  pageSize: queryInt({ min: 1 }),
});
const deleteQuery = z.object({ version: queryInt({ min: 1 }) });

/** Money in poisha (whole taka). */
@Controller('admin/coupons')
export class AdminCouponsController {
  constructor(
    private readonly coupons: AdminCouponsService,
    private readonly sessions: AdminSessionService,
  ) {}

  @Get()
  @RequirePermission('coupons.read')
  list(@Query({ schema: listQuery }) query: z.output<typeof listQuery>) {
    const { page, pageSize, ...filters } = query;
    return this.coupons.list(
      { q: filters.q || undefined, state: filters.state },
      pageRequest(page, pageSize, { pageSize: 20, maxPageSize: 100 }),
    );
  }

  @Get(':id')
  @RequirePermission('coupons.read')
  get(@Param('id', { schema: uuidItem }) id: string) {
    return this.coupons.get(id);
  }

  @Post()
  @RequirePermission('coupons.write')
  create(
    @CurrentAdmin() admin: AdminPrincipal,
    @Body({ schema: createCouponSchema }) body: z.output<typeof createCouponSchema>,
    @Req() request: Request,
  ) {
    return this.coupons.create(this.actor(request, admin), body);
  }

  @Patch(':id')
  @RequirePermission('coupons.write')
  update(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Body({ schema: updateCouponSchema }) body: z.output<typeof updateCouponSchema>,
    @Req() request: Request,
  ) {
    return this.coupons.update(this.actor(request, admin), id, body);
  }

  @Post(':id/deactivate')
  @HttpCode(200)
  @RequirePermission('coupons.write')
  deactivate(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Body({ schema: versionSchema }) body: z.output<typeof versionSchema>,
    @Req() request: Request,
  ) {
    return this.coupons.deactivate(this.actor(request, admin), id, body.version);
  }

  /** ?version=N. Unused coupons only (soft delete). */
  @Delete(':id')
  @HttpCode(204)
  @RequirePermission('coupons.write')
  async remove(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Query({ schema: deleteQuery }) query: z.output<typeof deleteQuery>,
    @Req() request: Request,
  ) {
    if (query.version === undefined) {
      throw validationException([{ message: 'Required', path: ['version'] }]);
    }
    await this.coupons.remove(this.actor(request, admin), id, query.version);
  }

  private actor(request: Request, admin: AdminPrincipal) {
    return this.sessions.actor(request, admin.adminId);
  }
}
