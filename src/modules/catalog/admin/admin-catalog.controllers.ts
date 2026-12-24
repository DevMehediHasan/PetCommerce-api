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

import { queryInt, queryText, uuidItem } from '../../../core/http/query-params.js';
import { CurrentAdmin, RequirePermission } from '../../admin/admin-access.js';
import { AdminSessionService, type AdminPrincipal } from '../../admin/admin-session.service.js';
import { versionQuery } from './admin-catalog.shared.js';
import {
  AdminAttributesService,
  createAttributeSchema,
  updateAttributeSchema,
} from './admin-attributes.service.js';
import {
  AdminBrandsService,
  createBrandSchema,
  updateBrandSchema,
} from './admin-brands.service.js';
import {
  AdminCategoriesService,
  createCategorySchema,
  updateCategorySchema,
} from './admin-categories.service.js';
import { AdminTagsService, existingTagSchema, renameTagSchema } from './admin-tags.service.js';

@Controller('admin/categories')
export class AdminCategoriesController {
  constructor(
    private readonly categories: AdminCategoriesService,
    private readonly sessions: AdminSessionService,
  ) {}

  /** Every category that is not deleted (inactive ones included), by path. */
  @Get()
  @RequirePermission('products.read')
  list() {
    return this.categories.list();
  }

  @Get(':id')
  @RequirePermission('products.read')
  get(@Param('id', { schema: uuidItem }) id: string) {
    return this.categories.get(id);
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('categories.write')
  create(
    @CurrentAdmin() admin: AdminPrincipal,
    @Body({ schema: createCategorySchema }) body: z.output<typeof createCategorySchema>,
    @Req() request: Request,
  ) {
    return this.categories.create(this.sessions.actor(request, admin.adminId), body);
  }

  @Patch(':id')
  @RequirePermission('categories.write')
  update(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Body({ schema: updateCategorySchema }) body: z.output<typeof updateCategorySchema>,
    @Req() request: Request,
  ) {
    return this.categories.update(this.sessions.actor(request, admin.adminId), id, body);
  }

  @Delete(':id')
  @HttpCode(204)
  @RequirePermission('categories.write')
  async remove(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Query({ schema: versionQuery }) query: z.output<typeof versionQuery>,
    @Req() request: Request,
  ): Promise<void> {
    await this.categories.remove(this.sessions.actor(request, admin.adminId), id, query.version);
  }
}

@Controller('admin/brands')
export class AdminBrandsController {
  constructor(
    private readonly brands: AdminBrandsService,
    private readonly sessions: AdminSessionService,
  ) {}

  @Get()
  @RequirePermission('products.read')
  list() {
    return this.brands.list();
  }

  @Get(':id')
  @RequirePermission('products.read')
  get(@Param('id', { schema: uuidItem }) id: string) {
    return this.brands.get(id);
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('brands.write')
  create(
    @CurrentAdmin() admin: AdminPrincipal,
    @Body({ schema: createBrandSchema }) body: z.output<typeof createBrandSchema>,
    @Req() request: Request,
  ) {
    return this.brands.create(this.sessions.actor(request, admin.adminId), body);
  }

  @Patch(':id')
  @RequirePermission('brands.write')
  update(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Body({ schema: updateBrandSchema }) body: z.output<typeof updateBrandSchema>,
    @Req() request: Request,
  ) {
    return this.brands.update(this.sessions.actor(request, admin.adminId), id, body);
  }

  @Delete(':id')
  @HttpCode(204)
  @RequirePermission('brands.write')
  async remove(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Query({ schema: versionQuery }) query: z.output<typeof versionQuery>,
    @Req() request: Request,
  ): Promise<void> {
    await this.brands.remove(this.sessions.actor(request, admin.adminId), id, query.version);
  }
}

const tagListQuery = z.object({ q: queryText(40), limit: queryInt({ min: 1, max: 500 }) });

@Controller('admin/tags')
export class AdminTagsController {
  constructor(
    private readonly tags: AdminTagsService,
    private readonly sessions: AdminSessionService,
  ) {}

  /** Tags in use with their product counts (most used first). */
  @Get()
  @RequirePermission('products.read')
  list(@Query({ schema: tagListQuery }) query: z.output<typeof tagListQuery>) {
    return this.tags.list(query.q || undefined, query.limit);
  }

  /** Rename; when `to` already exists the two tags merge. */
  @Post('rename')
  @HttpCode(200)
  @RequirePermission('products.write')
  rename(
    @CurrentAdmin() admin: AdminPrincipal,
    @Body({ schema: renameTagSchema }) body: z.output<typeof renameTagSchema>,
    @Req() request: Request,
  ) {
    return this.tags.rename(this.sessions.actor(request, admin.adminId), body.from, body.to);
  }

  @Delete(':tag')
  @RequirePermission('products.write')
  remove(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('tag', { schema: existingTagSchema }) tag: string,
    @Req() request: Request,
  ) {
    return this.tags.remove(this.sessions.actor(request, admin.adminId), tag);
  }
}

@Controller('admin/attributes')
export class AdminAttributesController {
  constructor(
    private readonly attributes: AdminAttributesService,
    private readonly sessions: AdminSessionService,
  ) {}

  @Get()
  @RequirePermission('products.read')
  list() {
    return this.attributes.list();
  }

  @Get(':id')
  @RequirePermission('products.read')
  get(@Param('id', { schema: uuidItem }) id: string) {
    return this.attributes.get(id);
  }

  @Post()
  @HttpCode(201)
  @RequirePermission('attributes.write')
  create(
    @CurrentAdmin() admin: AdminPrincipal,
    @Body({ schema: createAttributeSchema }) body: z.output<typeof createAttributeSchema>,
    @Req() request: Request,
  ) {
    return this.attributes.create(this.sessions.actor(request, admin.adminId), body);
  }

  @Patch(':id')
  @RequirePermission('attributes.write')
  update(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Body({ schema: updateAttributeSchema }) body: z.output<typeof updateAttributeSchema>,
    @Req() request: Request,
  ) {
    return this.attributes.update(this.sessions.actor(request, admin.adminId), id, body);
  }

  @Delete(':id')
  @HttpCode(204)
  @RequirePermission('attributes.write')
  async remove(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Query({ schema: versionQuery }) query: z.output<typeof versionQuery>,
    @Req() request: Request,
  ): Promise<void> {
    await this.attributes.remove(this.sessions.actor(request, admin.adminId), id, query.version);
  }
}
