import { Controller, Get, Param, Query } from '@nestjs/common';
import { z } from 'zod';

import type { Paginated, Review, ReviewSummary } from '../../contract/types/index.js';
import { PublicCache } from '../../core/http/public-cache.js';
import { queryEnum, queryInt } from '../../core/http/query-params.js';
import { MAX_PAGE } from '../catalog/product-query.js';
import { ReviewsService } from './reviews.service.js';

const reviewQuery = z.object({
  page: queryInt({ max: MAX_PAGE }),
  pageSize: queryInt(),
  sort: queryEnum(['newest', 'rating_desc', 'rating_asc']),
  rating: queryInt({ max: 5 }),
});

@Controller('products/:productId/reviews')
export class ReviewsController {
  constructor(private readonly reviews: ReviewsService) {}

  @Get()
  @PublicCache()
  list(
    @Param('productId') productId: string,
    @Query({ schema: reviewQuery }) query: z.output<typeof reviewQuery>,
  ): Promise<Paginated<Review>> {
    return this.reviews.list(productId, query);
  }

  @Get('summary')
  @PublicCache()
  summary(@Param('productId') productId: string): Promise<ReviewSummary> {
    return this.reviews.summary(productId);
  }
}
