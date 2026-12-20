import { Module } from '@nestjs/common';

import { CatalogModule } from '../catalog/catalog.module.js';
import {
  BannersController,
  BlogController,
  PagesController,
  PromotionsController,
} from './content.controllers.js';
import { ContentService } from './content.service.js';

@Module({
  imports: [CatalogModule],
  controllers: [BannersController, PromotionsController, BlogController, PagesController],
  providers: [ContentService],
})
export class ContentModule {}
