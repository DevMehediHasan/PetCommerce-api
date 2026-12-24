import { Controller, Get, Query } from '@nestjs/common';
import { z } from 'zod';

import { AppException } from '../../core/errors/app-exception.js';
import { ErrorCode } from '../../core/errors/error-codes.js';
import { PublicCache } from '../../core/http/public-cache.js';
import { queryEnum, queryText } from '../../core/http/query-params.js';
import { RateLimit } from '../../core/rate-limit/rate-limit.decorator.js';
import { type ResolvedSlug, SlugsService } from './slugs.service.js';

const resolveQuery = z.object({
  type: queryEnum(['product', 'category', 'brand', 'blog_post'] as const).pipe(
    z.enum(['product', 'category', 'brand', 'blog_post'], { error: 'Type is required' }),
  ),
  /** A slug, or for categories the full path ("dog/dog-food"). */
  slug: queryText(500).pipe(z.string({ error: 'Slug is required' }).min(1, 'Slug is required')),
});

/**
 * Old URL → current URL, for the frontend proxy (301). 200 { type, slug, path? } when the
 * entity is publicly visible (a live slug/path resolves to itself), 404 NOT_FOUND otherwise.
 */
@Controller('slug-redirects')
export class SlugRedirectsController {
  constructor(private readonly slugs: SlugsService) {}

  @Get('resolve')
  @PublicCache()
  @RateLimit({ name: 'slug-resolve', limit: 120, windowSeconds: 60 })
  async resolve(@Query({ schema: resolveQuery }) query: z.output<typeof resolveQuery>) {
    const key =
      query.type === 'category' ? query.slug.split('/').filter(Boolean).join('/') : query.slug;
    const resolved: ResolvedSlug | null = await this.slugs.resolve(query.type, key);
    if (!resolved) throw new AppException(404, ErrorCode.NOT_FOUND, 'Not found');
    return resolved;
  }
}
