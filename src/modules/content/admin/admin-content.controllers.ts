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
  AdminBlogService,
  createBlogCategorySchema,
  createBlogPostSchema,
  updateBlogCategorySchema,
  updateBlogPostSchema,
} from './admin-blog.service.js';
import {
  AdminMerchService,
  createBannerSchema,
  createFlashSaleSchema,
  updateBannerSchema,
  updateFlashSaleSchema,
} from './admin-merch.service.js';
import {
  AdminPagesService,
  createFaqSchema,
  createPageSchema,
  updateFaqSchema,
  updatePageSchema,
} from './admin-pages.service.js';

const versionBody = z.strictObject({ version: z.int().min(1) });
const deleteQuery = z.object({ version: queryInt({ min: 1 }) });

function requiredVersion(version: number | undefined): number {
  if (version === undefined)
    throw validationException([{ message: 'Required', path: ['version'] }]);
  return version;
}

/** Shared base: every content route needs content.write (read included: staff-only drafts). */
abstract class ContentController {
  constructor(protected readonly sessions: AdminSessionService) {}

  protected actor(request: Request, admin: AdminPrincipal) {
    return this.sessions.actor(request, admin.adminId);
  }
}

const bannerQuery = z.object({ placement: queryEnum(['home_hero', 'home_promo'] as const) });

@Controller('admin/banners')
export class AdminBannersController extends ContentController {
  constructor(
    private readonly merch: AdminMerchService,
    sessions: AdminSessionService,
  ) {
    super(sessions);
  }

  @Get()
  @RequirePermission('content.write')
  list(@Query({ schema: bannerQuery }) query: z.output<typeof bannerQuery>) {
    return this.merch.listBanners(query.placement);
  }

  @Get(':id')
  @RequirePermission('content.write')
  get(@Param('id', { schema: uuidItem }) id: string) {
    return this.merch.getBanner(id);
  }

  @Post()
  @RequirePermission('content.write')
  create(
    @CurrentAdmin() admin: AdminPrincipal,
    @Body({ schema: createBannerSchema }) body: z.output<typeof createBannerSchema>,
    @Req() request: Request,
  ) {
    return this.merch.createBanner(this.actor(request, admin), body);
  }

  @Patch(':id')
  @RequirePermission('content.write')
  update(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Body({ schema: updateBannerSchema }) body: z.output<typeof updateBannerSchema>,
    @Req() request: Request,
  ) {
    return this.merch.updateBanner(this.actor(request, admin), id, body);
  }

  @Delete(':id')
  @HttpCode(204)
  @RequirePermission('content.write')
  async remove(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Query({ schema: deleteQuery }) query: z.output<typeof deleteQuery>,
    @Req() request: Request,
  ) {
    await this.merch.removeBanner(this.actor(request, admin), id, requiredVersion(query.version));
  }
}

@Controller('admin/flash-sales')
export class AdminFlashSalesController extends ContentController {
  constructor(
    private readonly merch: AdminMerchService,
    sessions: AdminSessionService,
  ) {
    super(sessions);
  }

  @Get()
  @RequirePermission('content.write')
  list() {
    return this.merch.listFlashSales();
  }

  @Get(':id')
  @RequirePermission('content.write')
  get(@Param('id', { schema: uuidItem }) id: string) {
    return this.merch.getFlashSale(id);
  }

  @Post()
  @RequirePermission('content.write')
  create(
    @CurrentAdmin() admin: AdminPrincipal,
    @Body({ schema: createFlashSaleSchema }) body: z.output<typeof createFlashSaleSchema>,
    @Req() request: Request,
  ) {
    return this.merch.createFlashSale(this.actor(request, admin), body);
  }

  @Patch(':id')
  @RequirePermission('content.write')
  update(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Body({ schema: updateFlashSaleSchema }) body: z.output<typeof updateFlashSaleSchema>,
    @Req() request: Request,
  ) {
    return this.merch.updateFlashSale(this.actor(request, admin), id, body);
  }

  @Delete(':id')
  @HttpCode(204)
  @RequirePermission('content.write')
  async remove(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Query({ schema: deleteQuery }) query: z.output<typeof deleteQuery>,
    @Req() request: Request,
  ) {
    await this.merch.removeFlashSale(
      this.actor(request, admin),
      id,
      requiredVersion(query.version),
    );
  }
}

@Controller('admin/blog-categories')
export class AdminBlogCategoriesController extends ContentController {
  constructor(
    private readonly blog: AdminBlogService,
    sessions: AdminSessionService,
  ) {
    super(sessions);
  }

  @Get()
  @RequirePermission('content.write')
  list() {
    return this.blog.listCategories();
  }

  @Post()
  @RequirePermission('content.write')
  create(
    @CurrentAdmin() admin: AdminPrincipal,
    @Body({ schema: createBlogCategorySchema }) body: z.output<typeof createBlogCategorySchema>,
    @Req() request: Request,
  ) {
    return this.blog.createCategory(this.actor(request, admin), body);
  }

  @Patch(':id')
  @RequirePermission('content.write')
  update(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Body({ schema: updateBlogCategorySchema }) body: z.output<typeof updateBlogCategorySchema>,
    @Req() request: Request,
  ) {
    return this.blog.updateCategory(this.actor(request, admin), id, body);
  }

  @Delete(':id')
  @HttpCode(204)
  @RequirePermission('content.write')
  async remove(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Query({ schema: deleteQuery }) query: z.output<typeof deleteQuery>,
    @Req() request: Request,
  ) {
    await this.blog.removeCategory(this.actor(request, admin), id, requiredVersion(query.version));
  }
}

const postsQuery = z.object({
  status: queryEnum(['draft', 'published'] as const),
  categoryId: uuidItem.optional(),
  q: queryText(100),
  page: queryInt({ min: 1 }),
  pageSize: queryInt({ min: 1 }),
});

@Controller('admin/blog-posts')
export class AdminBlogPostsController extends ContentController {
  constructor(
    private readonly blog: AdminBlogService,
    sessions: AdminSessionService,
  ) {
    super(sessions);
  }

  @Get()
  @RequirePermission('content.write')
  list(@Query({ schema: postsQuery }) query: z.output<typeof postsQuery>) {
    const { page, pageSize, ...filters } = query;
    return this.blog.listPosts(
      { status: filters.status, categoryId: filters.categoryId, q: filters.q || undefined },
      pageRequest(page, pageSize, { pageSize: 20, maxPageSize: 100 }),
    );
  }

  @Get(':id')
  @RequirePermission('content.write')
  get(@Param('id', { schema: uuidItem }) id: string) {
    return this.blog.getPost(id);
  }

  @Post()
  @RequirePermission('content.write')
  create(
    @CurrentAdmin() admin: AdminPrincipal,
    @Body({ schema: createBlogPostSchema }) body: z.output<typeof createBlogPostSchema>,
    @Req() request: Request,
  ) {
    return this.blog.createPost(this.actor(request, admin), body);
  }

  @Patch(':id')
  @RequirePermission('content.write')
  update(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Body({ schema: updateBlogPostSchema }) body: z.output<typeof updateBlogPostSchema>,
    @Req() request: Request,
  ) {
    return this.blog.updatePost(this.actor(request, admin), id, body);
  }

  @Post(':id/publish')
  @HttpCode(200)
  @RequirePermission('content.write')
  publish(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Body({ schema: versionBody }) body: z.output<typeof versionBody>,
    @Req() request: Request,
  ) {
    return this.blog.publishPost(this.actor(request, admin), id, body.version);
  }

  @Post(':id/unpublish')
  @HttpCode(200)
  @RequirePermission('content.write')
  unpublish(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Body({ schema: versionBody }) body: z.output<typeof versionBody>,
    @Req() request: Request,
  ) {
    return this.blog.unpublishPost(this.actor(request, admin), id, body.version);
  }

  @Delete(':id')
  @HttpCode(204)
  @RequirePermission('content.write')
  async remove(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Query({ schema: deleteQuery }) query: z.output<typeof deleteQuery>,
    @Req() request: Request,
  ) {
    await this.blog.removePost(this.actor(request, admin), id, requiredVersion(query.version));
  }
}

@Controller('admin/pages')
export class AdminPagesController extends ContentController {
  constructor(
    private readonly pages: AdminPagesService,
    sessions: AdminSessionService,
  ) {
    super(sessions);
  }

  @Get()
  @RequirePermission('content.write')
  list() {
    return this.pages.listPages();
  }

  @Get(':id')
  @RequirePermission('content.write')
  get(@Param('id', { schema: uuidItem }) id: string) {
    return this.pages.getPage(id);
  }

  @Post()
  @RequirePermission('content.write')
  create(
    @CurrentAdmin() admin: AdminPrincipal,
    @Body({ schema: createPageSchema }) body: z.output<typeof createPageSchema>,
    @Req() request: Request,
  ) {
    return this.pages.createPage(this.actor(request, admin), body);
  }

  @Patch(':id')
  @RequirePermission('content.write')
  update(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Body({ schema: updatePageSchema }) body: z.output<typeof updatePageSchema>,
    @Req() request: Request,
  ) {
    return this.pages.updatePage(this.actor(request, admin), id, body);
  }

  @Post(':id/publish')
  @HttpCode(200)
  @RequirePermission('content.write')
  publish(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Body({ schema: versionBody }) body: z.output<typeof versionBody>,
    @Req() request: Request,
  ) {
    return this.pages.setPagePublished(this.actor(request, admin), id, body.version, true);
  }

  @Post(':id/unpublish')
  @HttpCode(200)
  @RequirePermission('content.write')
  unpublish(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Body({ schema: versionBody }) body: z.output<typeof versionBody>,
    @Req() request: Request,
  ) {
    return this.pages.setPagePublished(this.actor(request, admin), id, body.version, false);
  }

  @Delete(':id')
  @HttpCode(204)
  @RequirePermission('content.write')
  async remove(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Query({ schema: deleteQuery }) query: z.output<typeof deleteQuery>,
    @Req() request: Request,
  ) {
    await this.pages.removePage(this.actor(request, admin), id, requiredVersion(query.version));
  }
}

@Controller('admin/faqs')
export class AdminFaqsController extends ContentController {
  constructor(
    private readonly pages: AdminPagesService,
    sessions: AdminSessionService,
  ) {
    super(sessions);
  }

  @Get()
  @RequirePermission('content.write')
  list() {
    return this.pages.listFaqs();
  }

  @Get(':id')
  @RequirePermission('content.write')
  get(@Param('id', { schema: uuidItem }) id: string) {
    return this.pages.getFaq(id);
  }

  @Post()
  @RequirePermission('content.write')
  create(
    @CurrentAdmin() admin: AdminPrincipal,
    @Body({ schema: createFaqSchema }) body: z.output<typeof createFaqSchema>,
    @Req() request: Request,
  ) {
    return this.pages.createFaq(this.actor(request, admin), body);
  }

  @Patch(':id')
  @RequirePermission('content.write')
  update(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Body({ schema: updateFaqSchema }) body: z.output<typeof updateFaqSchema>,
    @Req() request: Request,
  ) {
    return this.pages.updateFaq(this.actor(request, admin), id, body);
  }

  @Delete(':id')
  @HttpCode(204)
  @RequirePermission('content.write')
  async remove(
    @CurrentAdmin() admin: AdminPrincipal,
    @Param('id', { schema: uuidItem }) id: string,
    @Query({ schema: deleteQuery }) query: z.output<typeof deleteQuery>,
    @Req() request: Request,
  ) {
    await this.pages.removeFaq(this.actor(request, admin), id, requiredVersion(query.version));
  }
}
