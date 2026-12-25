import { Body, Controller, Get, HttpCode, Param, Post, Put, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';

import { pageRequest } from '../../../core/http/pagination.js';
import {
  queryEnum,
  queryFlag,
  queryInt,
  queryText,
  uuidItem,
} from '../../../core/http/query-params.js';
import { CurrentAdmin, RequirePermission } from '../../admin/admin-access.js';
import { type AdminPrincipal, AdminSessionService } from '../../admin/admin-session.service.js';
import {
  AdminOrdersService,
  cancelSchema,
  deliveryFailedSchema,
  noteSchema,
  refundCreateSchema,
  returnSchema,
  shippingSchema,
  statusChangeSchema,
} from './admin-orders.service.js';

const optionalDate = z.preprocess(
  (v) => (v === '' ? undefined : v),
  z.iso.date({ error: 'Use YYYY-MM-DD' }).optional(),
);
const listQuery = z.object({
  q: queryText(40),
  status: queryEnum([
    'pending',
    'confirmed',
    'packed',
    'shipped',
    'delivered',
    'cancelled',
    'returned',
  ] as const),
  paymentStatus: queryEnum(['unpaid', 'pending', 'paid', 'failed', 'refunded'] as const),
  paymentMethod: queryEnum(['cod', 'bkash', 'nagad', 'card'] as const),
  from: optionalDate,
  to: optionalDate,
  needsReview: queryFlag(),
  sort: queryEnum(['newest', 'oldest', 'total_desc', 'total_asc'] as const),
  page: queryInt({ min: 1 }),
  pageSize: queryInt({ min: 1 }),
});

@Controller('admin/orders')
export class AdminOrdersController {
  constructor(
    private readonly orders: AdminOrdersService,
    private readonly sessions: AdminSessionService,
  ) {}

  /** Paginated; q = order number or phone (exact). Phones masked. */
  @Get()
  @RequirePermission('orders.read')
  list(@Query({ schema: listQuery }) query: z.output<typeof listQuery>) {
    const { page, pageSize, q, ...filters } = query;
    return this.orders.list(
      { ...filters, q: q || undefined },
      pageRequest(page, pageSize, { pageSize: 20, maxPageSize: 100 }),
    );
  }

  /** Internal note, customer IP and user agent only with orders.notes. */
  @Get(':id')
  @RequirePermission('orders.read')
  get(@CurrentAdmin() admin: AdminPrincipal, @Param('id', { schema: uuidItem }) id: string) {
    return this.orders.get(admin, id);
  }

  /** confirmed / packed / shipped (courier) / delivered. */
  @Post(':id/status')
  @HttpCode(200)
  @RequirePermission('orders.update')
  status(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Body({ schema: statusChangeSchema }) body: z.output<typeof statusChangeSchema>,
    @Req() request: Request,
  ) {
    return this.orders.changeStatus(admin, this.actor(request, admin), id, body);
  }

  @Put(':id/shipping')
  @RequirePermission('orders.update')
  shipping(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Body({ schema: shippingSchema }) body: z.output<typeof shippingSchema>,
    @Req() request: Request,
  ) {
    return this.orders.updateShipping(admin, this.actor(request, admin), id, body);
  }

  @Post(':id/cancel')
  @HttpCode(200)
  @RequirePermission('orders.cancel')
  cancel(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Body({ schema: cancelSchema }) body: z.output<typeof cancelSchema>,
    @Req() request: Request,
  ) {
    return this.orders.cancel(admin, this.actor(request, admin), id, body);
  }

  /** shipped → returned (delivery_failed). */
  @Post(':id/delivery-failed')
  @HttpCode(200)
  @RequirePermission('orders.update')
  deliveryFailed(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Body({ schema: deliveryFailedSchema }) body: z.output<typeof deliveryFailedSchema>,
    @Req() request: Request,
  ) {
    return this.orders.deliveryFailed(admin, this.actor(request, admin), id, body);
  }

  /** delivered → returned (whole order). A refund needs refunds.create too. */
  @Post(':id/return')
  @HttpCode(200)
  @RequirePermission('orders.update')
  returnOrder(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Body({ schema: returnSchema }) body: z.output<typeof returnSchema>,
    @Req() request: Request,
  ) {
    return this.orders.returnOrder(admin, this.actor(request, admin), id, body);
  }

  /** A pending refund (partial allowed), sent or recorded later via /admin/refunds/:id/process. */
  @Post(':id/refunds')
  @RequirePermission('refunds.create')
  createRefund(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Body({ schema: refundCreateSchema }) body: z.output<typeof refundCreateSchema>,
    @Req() request: Request,
  ) {
    return this.orders.createRefund(admin, this.actor(request, admin), id, body);
  }

  @Put(':id/note')
  @RequirePermission('orders.notes')
  note(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Body({ schema: noteSchema }) body: z.output<typeof noteSchema>,
    @Req() request: Request,
  ) {
    return this.orders.setNote(admin, this.actor(request, admin), id, body);
  }

  private actor(request: Request, admin: AdminPrincipal) {
    return this.sessions.actor(request, admin.adminId);
  }
}
