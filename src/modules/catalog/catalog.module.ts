import { Module } from '@nestjs/common';

import { SearchModule } from '../search/search.module.js';
import { SettingsModule } from '../settings/settings.module.js';
import { BrandsService } from './brands.service.js';
import {
  AttributesController,
  BrandsController,
  CategoriesController,
  ProductsController,
  SearchController,
} from './catalog.controllers.js';
import { ProductsService } from './products.service.js';
import { TaxonomyService } from './taxonomy.js';

@Module({
  imports: [SearchModule, SettingsModule],
  controllers: [
    ProductsController,
    SearchController,
    CategoriesController,
    BrandsController,
    AttributesController,
  ],
  providers: [ProductsService, TaxonomyService, BrandsService],
  exports: [ProductsService, TaxonomyService],
})
export class CatalogModule {}
