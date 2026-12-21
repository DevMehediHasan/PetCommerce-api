import { Body, Controller, Get, Param, Post, Query, UseGuards } from '@nestjs/common';
import { z } from 'zod';

import type { Review, ReviewEligibility } from '../../contract/types/index.js';
import { reviewFormSchema } from '../../contract/validation.js';
import { uuidItem } from '../../core/http/query-params.js';
import {
  CurrentCustomer,
  CustomerAuthGuard,
  type CurrentSession,
} from '../session/customer-auth.guard.js';
import { type ReviewInput, ReviewSubmissionsService } from './review-submissions.service.js';

const eligibilityQuery = z.object({ productId: uuidItem });

@Controller()
@UseGuards(CustomerAuthGuard)
export class ReviewSubmissionsController {
  constructor(private readonly submissions: ReviewSubmissionsService) {}

  /** 201 Review with status "pending" (shown publicly once approved). */
  @Post('products/:productId/reviews')
  submit(
    @CurrentCustomer() current: CurrentSession,
    @Param('productId') productId: string,
    @Body({ schema: reviewFormSchema }) body: ReviewInput,
  ): Promise<Review> {
    return this.submissions.submit(current.user, productId, body);
  }

  @Get('me/reviews/eligibility')
  eligibility(
    @CurrentCustomer() current: CurrentSession,
    @Query({ schema: eligibilityQuery }) query: z.output<typeof eligibilityQuery>,
  ): Promise<ReviewEligibility> {
    return this.submissions.eligibility(current.user.id, query.productId);
  }
}
