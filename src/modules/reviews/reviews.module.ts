import { Module } from '@nestjs/common';

import { CatalogModule } from '../catalog/catalog.module.js';
import { OrdersModule } from '../orders/orders.module.js';
import { SessionModule } from '../session/session.module.js';
import { ReviewSubmissionsController } from './review-submissions.controller.js';
import { ReviewSubmissionsService } from './review-submissions.service.js';
import { ReviewsController } from './reviews.controller.js';
import { ReviewsService } from './reviews.service.js';

@Module({
  imports: [CatalogModule, OrdersModule, SessionModule],
  controllers: [ReviewsController, ReviewSubmissionsController],
  providers: [ReviewsService, ReviewSubmissionsService],
  exports: [ReviewsService],
})
export class ReviewsModule {}
