import { Module } from '@nestjs/common';

import { AdminModule } from '../admin/admin.module.js';
import { MediaModule } from '../media/media.module.js';
import { SearchModule } from '../search/search.module.js';
import { SettingsModule } from '../settings/settings.module.js';
import { AdminAttributesService } from './admin/admin-attributes.service.js';
import { AdminBrandsService } from './admin/admin-brands.service.js';
import {
  AdminAttributesController,
  AdminBrandsController,
  AdminCategoriesController,
  AdminTagsController,
} from './admin/admin-catalog.controllers.js';
import { AdminCategoriesService } from './admin/admin-categories.service.js';
import { AdminTagsService } from './admin/admin-tags.service.js';
import { BrandsService } from './brands.service.js';
import {
  AttributesController,
  BrandsController,
  CategoriesController,
  ProductsController,
  SearchController,
} from './catalog.controllers.js';
import { ProductsService } from './products.service.js';
import { SlugRedirectsController } from './slug-redirects.controller.js';
import { SlugsService } from './slugs.service.js';
import { TaxonomyService } from './taxonomy.js';

@Module({
  imports: [SearchModule, SettingsModule, AdminModule, MediaModule],
  controllers: [
    ProductsController,
    SearchController,
    CategoriesController,
    BrandsController,
    AttributesController,
    SlugRedirectsController,
    AdminCategoriesController,
    AdminBrandsController,
    AdminTagsController,
    AdminAttributesController,
  ],
  providers: [
    ProductsService,
    TaxonomyService,
    BrandsService,
    SlugsService,
    AdminCategoriesService,
    AdminBrandsService,
    AdminTagsService,
    AdminAttributesService,
  ],
  exports: [ProductsService, TaxonomyService, SlugsService],
})
export class CatalogModule {}
