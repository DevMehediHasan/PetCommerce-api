import { Injectable } from '@nestjs/common';
import type { z } from 'zod';

import type { Review, ReviewEligibility, User } from '../../contract/types/index.js';
import type { reviewFormSchema } from '../../contract/validation.js';
import { AppException } from '../../core/errors/app-exception.js';
import { ErrorCode } from '../../core/errors/error-codes.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { type Clock, InjectClock } from '../../core/time/clock.js';
import { Prisma } from '../../generated/prisma/client.js';
import { productNotFound, ProductsService } from '../catalog/products.service.js';
import { OrderPurchasesService } from '../orders/order-purchases.service.js';
import { toReview } from './reviews.service.js';

export type ReviewInput = z.output<typeof reviewFormSchema>;

/**
 * Public author name: first name + last initial ("Rakib H."), so a customer's full name is not
 * published next to their purchase. A single-word name is shown as is.
 */
export function reviewAuthorName(fullName: string): string {
  const words = fullName.trim().split(/\s+/).filter(Boolean);
  if (words.length < 2) return words[0] ?? 'Customer';
  const initial = Array.from(words.at(-1)!)[0]!.toLocaleUpperCase();
  return `${words[0]} ${initial}.`;
}

/**
 * Review submit (POST /products/:productId/reviews) and eligibility
 * (GET /me/reviews/eligibility). Verified purchases only: a DELIVERED order of this customer
 * with the product. One review per customer and product. New reviews wait for moderation
 * (B5b), so they change neither the public list nor the product's rating until approved.
 */
@Injectable()
export class ReviewSubmissionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly products: ProductsService,
    private readonly purchases: OrderPurchasesService,
    @InjectClock() private readonly clock: Clock,
  ) {}

  async eligibility(userId: string, productId: string): Promise<ReviewEligibility> {
    if (!(await this.products.isLive(productId))) throw productNotFound();
    const existing = await this.prisma.review.findUnique({
      where: { userId_productId: { userId, productId } },
    });
    if (existing)
      return { canReview: false, reason: 'already_reviewed', review: toReview(existing) };
    const items = await this.purchases.deliveredItemIds(userId, productId);
    return items.length
      ? { canReview: true, reason: null, review: null }
      : { canReview: false, reason: 'not_purchased', review: null };
  }

  async submit(user: User, productId: string, input: ReviewInput): Promise<Review> {
    if (!(await this.products.isLive(productId))) throw productNotFound();
    const alreadyReviewed = () =>
      new AppException(
        409,
        ErrorCode.REVIEW_ALREADY_EXISTS,
        'You have already reviewed this product.',
      );

    const existing = await this.prisma.review.findUnique({
      where: { userId_productId: { userId: user.id, productId } },
      select: { id: true },
    });
    if (existing) throw alreadyReviewed();
    const [orderItemId] = await this.purchases.deliveredItemIds(user.id, productId);
    if (!orderItemId) {
      throw new AppException(
        403,
        ErrorCode.REVIEW_NOT_ELIGIBLE,
        'You can review this product once your order with it has been delivered.',
      );
    }
    try {
      const row = await this.prisma.review.create({
        data: {
          productId,
          userId: user.id,
          orderItemId,
          authorName: reviewAuthorName(user.name),
          rating: input.rating,
          title: input.title ?? null,
          body: input.body,
          isVerifiedPurchase: true,
          status: 'pending',
          createdAt: this.clock.now(),
        },
      });
      return toReview(row);
    } catch (error) {
      // A concurrent submit won the unique (user, product) / order item race.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw alreadyReviewed();
      }
      throw error;
    }
  }
}
