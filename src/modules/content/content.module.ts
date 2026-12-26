import { Module } from '@nestjs/common';

import { AdminModule } from '../admin/admin.module.js';
import { CatalogModule } from '../catalog/catalog.module.js';
import { MediaModule } from '../media/media.module.js';
import { RevalidationModule } from '../revalidation/revalidation.module.js';
import { AdminBlogService } from './admin/admin-blog.service.js';
import {
  AdminBannersController,
  AdminBlogCategoriesController,
  AdminBlogPostsController,
  AdminFaqsController,
  AdminFlashSalesController,
  AdminPagesController,
} from './admin/admin-content.controllers.js';
import { AdminMerchService } from './admin/admin-merch.service.js';
import { AdminPagesService } from './admin/admin-pages.service.js';
import {
  BannersController,
  BlogController,
  PagesController,
  PromotionsController,
} from './content.controllers.js';
import { ContentScheduleService } from './content-schedule.service.js';
import { ContentService } from './content.service.js';

@Module({
  imports: [CatalogModule, AdminModule, MediaModule, RevalidationModule],
  controllers: [
    BannersController,
    PromotionsController,
    BlogController,
    PagesController,
    AdminBannersController,
    AdminFlashSalesController,
    AdminBlogCategoriesController,
    AdminBlogPostsController,
    AdminPagesController,
    AdminFaqsController,
  ],
  providers: [
    ContentService,
    ContentScheduleService,
    AdminMerchService,
    AdminBlogService,
    AdminPagesService,
  ],
})
export class ContentModule {}
