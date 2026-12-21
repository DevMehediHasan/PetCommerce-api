import { Injectable } from '@nestjs/common';

import { imageAssets, iso, optional } from '../../contract/mappers.js';
import type { Paginated, Review, ReviewQuery, ReviewSummary } from '../../contract/types/index.js';
import { pageRequest, paginated } from '../../core/http/pagination.js';
import { isUuid } from '../../core/http/query-params.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import type { Prisma, Review as ReviewRow } from '../../generated/prisma/client.js';

export const REVIEWS_PAGE_SIZE = 10;
export const REVIEWS_MAX_PAGE_SIZE = 60;

export function toReview(r: ReviewRow): Review {
  return {
    id: r.id,
    productId: r.productId,
    userId: r.userId,
    authorName: r.authorName,
    rating: r.rating,
    ...optional('title', r.title),
    body: r.body,
    images: imageAssets(r.images),
    isVerifiedPurchase: r.isVerifiedPurchase,
    status: r.status,
    createdAt: iso(r.createdAt),
  };
}

/** Approved reviews only; an unknown product simply has none (like the mock). */
@Injectable()
export class ReviewsService {
  constructor(private readonly prisma: PrismaService) {}

  async list(productId: string, query: ReviewQuery): Promise<Paginated<Review>> {
    const page = pageRequest(query.page, query.pageSize, {
      pageSize: REVIEWS_PAGE_SIZE,
      maxPageSize: REVIEWS_MAX_PAGE_SIZE,
    });
    if (!isUuid(productId)) return paginated([], 0, page);

    const where: Prisma.ReviewWhereInput = {
      productId,
      status: 'approved',
      ...(query.rating ? { rating: query.rating } : {}),
    };
    const newest: Prisma.ReviewOrderByWithRelationInput[] = [{ createdAt: 'desc' }, { id: 'desc' }];
    const orderBy =
      query.sort === 'rating_desc'
        ? [{ rating: 'desc' as const }, ...newest]
        : query.sort === 'rating_asc'
          ? [{ rating: 'asc' as const }, ...newest]
          : newest;

    const [total, rows] = await Promise.all([
      this.prisma.review.count({ where }),
      this.prisma.review.findMany({ where, orderBy, skip: page.offset, take: page.pageSize }),
    ]);
    return paginated(rows.map(toReview), total, page);
  }

  async summary(productId: string): Promise<ReviewSummary> {
    const distribution: ReviewSummary['distribution'] = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
    if (isUuid(productId)) {
      const groups = await this.prisma.review.groupBy({
        by: ['rating'],
        where: { productId, status: 'approved' },
        _count: { _all: true },
      });
      for (const g of groups) {
        if (g.rating >= 1 && g.rating <= 5)
          distribution[g.rating as 1 | 2 | 3 | 4 | 5] = g._count._all;
      }
    }
    const stars = [1, 2, 3, 4, 5] as const;
    const count = stars.reduce((sum, s) => sum + distribution[s], 0);
    const sum = stars.reduce((total, s) => total + s * distribution[s], 0);
    // 1 decimal, like the mock: Math.round(avg * 10) / 10.
    const average = count ? Math.round((sum / count) * 10) / 10 : 0;
    return { productId, average, count, distribution };
  }
}
