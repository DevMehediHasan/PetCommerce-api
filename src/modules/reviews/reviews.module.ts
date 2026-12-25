import { Module } from '@nestjs/common';

import { AdminModule } from '../admin/admin.module.js';
import { CatalogModule } from '../catalog/catalog.module.js';
import { OrdersModule } from '../orders/orders.module.js';
import { RevalidationModule } from '../revalidation/revalidation.module.js';
import { SessionModule } from '../session/session.module.js';
import { AdminReviewsController } from './admin/admin-reviews.controller.js';
import { AdminReviewsService } from './admin/admin-reviews.service.js';
import { ReviewSubmissionsController } from './review-submissions.controller.js';
import { ReviewSubmissionsService } from './review-submissions.service.js';
import { ReviewsController } from './reviews.controller.js';
import { ReviewsService } from './reviews.service.js';

@Module({
  imports: [AdminModule, CatalogModule, OrdersModule, RevalidationModule, SessionModule],
  controllers: [ReviewsController, ReviewSubmissionsController, AdminReviewsController],
  providers: [ReviewsService, ReviewSubmissionsService, AdminReviewsService],
  exports: [ReviewsService],
})
export class ReviewsModule {}
