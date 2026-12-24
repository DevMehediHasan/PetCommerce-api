import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
} from '@nestjs/common';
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
import { AdminSessionService, type AdminPrincipal } from '../../admin/admin-session.service.js';
import { versionQuery } from './admin-catalog.shared.js';
import {
  AdminProductsService,
  createProductSchema,
  gallerySchema,
  type ProductAction,
  statusChangeSchema,
  updateProductSchema,
} from './admin-products.service.js';
import {
  AdminVariantsService,
  createVariantSchema,
  stockAdjustmentSchema,
  updateVariantSchema,
} from './admin-variants.service.js';

const listQuery = z.object({
  q: queryText(100),
  status: queryEnum(['active', 'draft', 'archived'] as const),
  categoryId: z.preprocess((v) => (v === '' ? undefined : v), uuidItem.optional()),
  brandId: z.preprocess((v) => (v === '' ? undefined : v), uuidItem.optional()),
  tag: queryText(200),
  inStock: queryFlag(),
  lowStock: queryFlag(),
  sort: queryEnum(['newest', 'oldest', 'updated', 'name', 'price_asc', 'price_desc'] as const),
  page: queryInt({ min: 1 }),
  pageSize: queryInt({ min: 1 }),
});
const pageQuery = z.object({ page: queryInt({ min: 1 }), pageSize: queryInt({ min: 1 }) });

@Controller('admin/products')
export class AdminProductsController {
  constructor(
    private readonly products: AdminProductsService,
    private readonly variants: AdminVariantsService,
    private readonly sessions: AdminSessionService,
  ) {}

  /** Paginated list: q (name, slug, exact SKU), filters, sort. Deleted products excluded. */
  @Get()
  @RequirePermission('products.read')
  list(@Query({ schema: listQuery }) query: z.output<typeof listQuery>) {
    const { page, pageSize, q, ...filters } = query;
    return this.products.list(
      { ...filters, q: q || undefined },
      pageRequest(page, pageSize, { pageSize: 20, maxPageSize: 100 }),
    );
  }

  @Get(':id')
  @RequirePermission('products.read')
  get(@Param('id', { schema: uuidItem }) id: string) {
    return this.products.get(id);
  }

  /** Always a draft without variants. */
  @Post()
  @HttpCode(201)
  @RequirePermission('products.write')
  create(
    @CurrentAdmin() admin: AdminPrincipal,
    @Body({ schema: createProductSchema }) body: z.output<typeof createProductSchema>,
    @Req() request: Request,
  ) {
    return this.products.create(this.sessions.actor(request, admin.adminId), body);
  }

  @Patch(':id')
  @RequirePermission('products.write')
  update(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Body({ schema: updateProductSchema }) body: z.output<typeof updateProductSchema>,
    @Req() request: Request,
  ) {
    return this.products.update(this.sessions.actor(request, admin.adminId), id, body);
  }

  @Post(':id/publish')
  @HttpCode(200)
  @RequirePermission('products.write')
  publish(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Body({ schema: statusChangeSchema }) body: z.output<typeof statusChangeSchema>,
    @Req() request: Request,
  ) {
    return this.status(admin, request, id, 'publish', body.version);
  }

  @Post(':id/unpublish')
  @HttpCode(200)
  @RequirePermission('products.write')
  unpublish(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Body({ schema: statusChangeSchema }) body: z.output<typeof statusChangeSchema>,
    @Req() request: Request,
  ) {
    return this.status(admin, request, id, 'unpublish', body.version);
  }

  @Post(':id/archive')
  @HttpCode(200)
  @RequirePermission('products.write')
  archive(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Body({ schema: statusChangeSchema }) body: z.output<typeof statusChangeSchema>,
    @Req() request: Request,
  ) {
    return this.status(admin, request, id, 'archive', body.version);
  }

  @Post(':id/restore')
  @HttpCode(200)
  @RequirePermission('products.write')
  restore(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Body({ schema: statusChangeSchema }) body: z.output<typeof statusChangeSchema>,
    @Req() request: Request,
  ) {
    return this.status(admin, request, id, 'restore', body.version);
  }

  /** Soft delete (draft or archived only). */
  @Delete(':id')
  @HttpCode(204)
  @RequirePermission('products.write')
  async remove(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Query({ schema: versionQuery }) query: z.output<typeof versionQuery>,
    @Req() request: Request,
  ): Promise<void> {
    await this.products.remove(this.sessions.actor(request, admin.adminId), id, query.version);
  }

  /** The full ordered gallery: [{ id, alt }] (kept) / [{ mediaId, alt }] (new upload). */
  @Put(':id/images')
  @RequirePermission('products.write')
  gallery(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Body({ schema: gallerySchema }) body: z.output<typeof gallerySchema>,
    @Req() request: Request,
  ) {
    return this.products.setGallery(this.sessions.actor(request, admin.adminId), id, body);
  }

  /** Needs products.pricing too (price); initialStock > 0 needs inventory.adjust. */
  @Post(':id/variants')
  @HttpCode(201)
  @RequirePermission('products.write')
  createVariant(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Body({ schema: createVariantSchema }) body: z.output<typeof createVariantSchema>,
    @Req() request: Request,
  ) {
    return this.variants.create(admin, this.sessions.actor(request, admin.adminId), id, body);
  }

  private status(
    admin: AdminPrincipal,
    request: Request,
    id: string,
    action: ProductAction,
    version: number,
  ) {
    return this.products.changeStatus(
      this.sessions.actor(request, admin.adminId),
      id,
      action,
      version,
    );
  }
}

@Controller('admin/variants')
export class AdminVariantsController {
  constructor(
    private readonly variants: AdminVariantsService,
    private readonly sessions: AdminSessionService,
  ) {}

  /** price / compareAtPrice need products.pricing; stock is not editable here. */
  @Patch(':id')
  @RequirePermission('products.write')
  update(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Body({ schema: updateVariantSchema }) body: z.output<typeof updateVariantSchema>,
    @Req() request: Request,
  ) {
    return this.variants.update(admin, this.sessions.actor(request, admin.adminId), id, body);
  }

  /** ?version = the product's version. */
  @Delete(':id')
  @HttpCode(204)
  @RequirePermission('products.write')
  async remove(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Query({ schema: versionQuery }) query: z.output<typeof versionQuery>,
    @Req() request: Request,
  ): Promise<void> {
    await this.variants.remove(this.sessions.actor(request, admin.adminId), id, query.version);
  }

  @Post(':id/stock-adjustments')
  @HttpCode(201)
  @RequirePermission('inventory.adjust')
  adjust(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Body({ schema: stockAdjustmentSchema }) body: z.output<typeof stockAdjustmentSchema>,
    @Req() request: Request,
  ) {
    return this.variants.adjustStock(admin, this.sessions.actor(request, admin.adminId), id, body);
  }

  @Get(':id/movements')
  @RequirePermission('products.read')
  movements(
    @Param('id', { schema: uuidItem }) id: string,
    @Query({ schema: pageQuery }) query: z.output<typeof pageQuery>,
  ) {
    return this.variants.movements(
      id,
      pageRequest(query.page, query.pageSize, { pageSize: 50, maxPageSize: 200 }),
    );
  }
}
