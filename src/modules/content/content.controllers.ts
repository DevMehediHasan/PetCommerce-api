import { Controller, Get, Param, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';

import type {
  Banner,
  BlogCategory,
  BlogPost,
  BlogPostSummary,
  Paginated,
} from '../../contract/types/index.js';
import { PublicCache } from '../../core/http/public-cache.js';
import { queryEnum, queryInt, queryText } from '../../core/http/query-params.js';
import { MAX_PAGE } from '../catalog/product-query.js';
import { ContentService, type FaqGroup, type PublicPage } from './content.service.js';

const bannersQuery = z.object({
  placement: queryEnum(['home_hero', 'home_promo']).pipe(
    z.enum(['home_hero', 'home_promo'], { error: 'Placement is required' }),
  ),
});

@Controller('banners')
export class BannersController {
  constructor(private readonly content: ContentService) {}

  @Get()
  @PublicCache()
  list(@Query({ schema: bannersQuery }) query: z.output<typeof bannersQuery>): Promise<Banner[]> {
    return this.content.banners(query.placement);
  }
}

@Controller('promotions')
export class PromotionsController {
  constructor(private readonly content: ContentService) {}

  /** The running flash sale, or a JSON `null` body (200) when there is none. */
  @Get('flash-sale/active')
  @PublicCache()
  async activeFlashSale(@Res() response: Response): Promise<void> {
    // Written directly: Nest would send an empty body for null, which is not valid JSON.
    response.json(await this.content.activeFlashSale());
  }
}

const postsQuery = z.object({
  category: queryText(200),
  page: queryInt({ max: MAX_PAGE }),
  pageSize: queryInt(),
});
const relatedQuery = z.object({ limit: queryInt({ max: 1000 }) });
const RELATED_POSTS_DEFAULT = 3;

@Controller('blog')
export class BlogController {
  constructor(private readonly content: ContentService) {}

  @Get('categories')
  @PublicCache()
  categories(): Promise<BlogCategory[]> {
    return this.content.blogCategories();
  }

  @Get('posts')
  @PublicCache()
  posts(
    @Query({ schema: postsQuery }) query: z.output<typeof postsQuery>,
  ): Promise<Paginated<BlogPostSummary>> {
    return this.content.blogPosts(query);
  }

  @Get('posts/:slug')
  @PublicCache()
  post(@Param('slug') slug: string): Promise<BlogPost> {
    return this.content.blogPost(slug);
  }

  @Get('posts/:slug/related')
  @PublicCache()
  related(
    @Param('slug') slug: string,
    @Query({ schema: relatedQuery }) query: z.output<typeof relatedQuery>,
  ): Promise<BlogPostSummary[]> {
    return this.content.relatedPosts(slug, query.limit ?? RELATED_POSTS_DEFAULT);
  }
}

@Controller()
export class PagesController {
  constructor(private readonly content: ContentService) {}

  /** Static pages (about, policies, terms) — HTML sanitized on write. */
  @Get('pages/:slug')
  @PublicCache()
  page(@Param('slug') slug: string): Promise<PublicPage> {
    return this.content.page(slug);
  }

  @Get('faqs')
  @PublicCache()
  faqs(): Promise<FaqGroup[]> {
    return this.content.faqs();
  }
}
