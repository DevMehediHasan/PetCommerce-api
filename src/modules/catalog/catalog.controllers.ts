import { Controller, Get, Param, Query } from '@nestjs/common';
import { z } from 'zod';

import type {
  Attribute,
  Brand,
  Category,
  CategoryDetail,
  CategoryNode,
  Paginated,
  ProductDetail,
  ProductFacets,
  ProductListItem,
  ProductQuery,
  SearchSuggestions,
} from '../../contract/types/index.js';
import { AppException } from '../../core/errors/app-exception.js';
import { ErrorCode } from '../../core/errors/error-codes.js';
import { PublicCache } from '../../core/http/public-cache.js';
import { queryText } from '../../core/http/query-params.js';
import { RateLimit } from '../../core/rate-limit/rate-limit.decorator.js';
import { BrandsService } from './brands.service.js';
import { productQuerySchema, relatedQuerySchema, suggestionsQuerySchema } from './product-query.js';
import { ProductsService } from './products.service.js';
import { TaxonomyService } from './taxonomy.js';

/** Listing/facets are the most requested (filters, infinite pages): a per-IP cap on top. */
const LISTING_LIMIT = { name: 'catalog-listing', limit: 180, windowSeconds: 60 };

@Controller('products')
export class ProductsController {
  constructor(private readonly products: ProductsService) {}

  @Get()
  @PublicCache()
  @RateLimit(LISTING_LIMIT)
  list(
    @Query({ schema: productQuerySchema }) query: ProductQuery,
  ): Promise<Paginated<ProductListItem>> {
    return this.products.list(query);
  }

  @Get('facets')
  @PublicCache()
  @RateLimit(LISTING_LIMIT)
  facets(@Query({ schema: productQuerySchema }) query: ProductQuery): Promise<ProductFacets> {
    return this.products.facets(query);
  }

  @Get(':slug')
  @PublicCache()
  detail(@Param('slug') slug: string): Promise<ProductDetail> {
    return this.products.detail(slug);
  }

  @Get(':id/related')
  @PublicCache()
  related(
    @Param('id') id: string,
    @Query({ schema: relatedQuerySchema }) query: z.output<typeof relatedQuerySchema>,
  ): Promise<ProductListItem[]> {
    return this.products.related(id, query.limit);
  }
}

@Controller('search')
export class SearchController {
  constructor(private readonly products: ProductsService) {}

  /** Typeahead: q < 2 characters → empty lists. */
  @Get('suggestions')
  @PublicCache(30, 120)
  @RateLimit({ name: 'search-suggestions', limit: 120, windowSeconds: 60 })
  suggestions(
    @Query({ schema: suggestionsQuerySchema }) query: z.output<typeof suggestionsQuerySchema>,
  ): Promise<SearchSuggestions> {
    return this.products.suggestions(query.q);
  }
}

const byPathQuery = z.object({
  path: queryText(500).pipe(z.string({ error: 'Path is required' }).min(1, 'Path is required')),
});

@Controller('categories')
export class CategoriesController {
  constructor(private readonly taxonomy: TaxonomyService) {}

  @Get()
  @PublicCache()
  async list(): Promise<Category[]> {
    return (await this.taxonomy.load()).list();
  }

  @Get('tree')
  @PublicCache()
  async tree(): Promise<CategoryNode[]> {
    return (await this.taxonomy.load()).tree();
  }

  /** ?path=dog/dog-food — the whole path must match the real ancestry. */
  @Get('by-path')
  @PublicCache()
  async byPath(
    @Query({ schema: byPathQuery }) query: z.output<typeof byPathQuery>,
  ): Promise<CategoryDetail> {
    const taxonomy = await this.taxonomy.load();
    const path = query.path.split('/').filter(Boolean).join('/');
    const category = taxonomy.categoryByPath(path);
    if (!category) throw new AppException(404, ErrorCode.NOT_FOUND, 'Category not found');
    return taxonomy.detail(category);
  }
}

@Controller('brands')
export class BrandsController {
  constructor(private readonly brands: BrandsService) {}

  @Get()
  @PublicCache()
  list(): Promise<Brand[]> {
    return this.brands.list();
  }

  @Get(':slug')
  @PublicCache()
  get(@Param('slug') slug: string): Promise<Brand> {
    return this.brands.get(slug);
  }
}

@Controller('attributes')
export class AttributesController {
  constructor(private readonly taxonomy: TaxonomyService) {}

  @Get()
  @PublicCache()
  async list(): Promise<Attribute[]> {
    return (await this.taxonomy.load()).attributes;
  }
}
