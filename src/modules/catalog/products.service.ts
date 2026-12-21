import { Injectable } from '@nestjs/common';

import { imageAsset, iso, optional, seoMeta } from '../../contract/mappers.js';
import type {
  AttributeFacet,
  FacetOption,
  ImageAsset,
  Paginated,
  ProductDetail,
  ProductFacets,
  ProductListItem,
  ProductQuery,
  ProductVariant,
  SearchSuggestions,
} from '../../contract/types/index.js';
import { AppException } from '../../core/errors/app-exception.js';
import { ErrorCode } from '../../core/errors/error-codes.js';
import { pageRequest, paginated } from '../../core/http/pagination.js';
import { isUuid } from '../../core/http/query-params.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { type Clock, InjectClock } from '../../core/time/clock.js';
import { SearchService, searchTerms } from '../search/search.service.js';
import { SettingsService } from '../settings/settings.service.js';
import {
  brandSummary,
  type ListItemRow,
  specifications,
  toAttributeValues,
  toListItem,
} from './product-mappers.js';
import { RELATED_DEFAULT_LIMIT, RELATED_MAX_LIMIT } from './product-query.js';
import {
  type FilterKey,
  liveProducts,
  productOrderBy,
  productWhere,
  type ResolvedQuery,
  resolveQuery,
} from './product-sql.js';
import { type Taxonomy, TaxonomyService } from './taxonomy.js';

export const DEFAULT_PAGE_SIZE = 24;
export const MAX_PAGE_SIZE = 60;
const SUGGESTION_LIMITS = { products: 6, categories: 4, brands: 3 } as const;

/** A purchasable variant as pricing and order snapshots see it. */
export interface PricingVariant {
  variantId: string;
  productId: string;
  productSlug: string;
  productName: string;
  variantName: string;
  sku: string;
  price: number;
  compareAtPrice: number | null;
  stock: number;
  image: ImageAsset | null;
}

export const productNotFound = () =>
  new AppException(404, ErrorCode.NOT_FOUND, 'Product not found');

/** Public product reads: listing, facets, search suggestions, detail, related products. */
@Injectable()
export class ProductsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly taxonomy: TaxonomyService,
    private readonly search: SearchService,
    private readonly settings: SettingsService,
    @InjectClock() private readonly clock: Clock,
  ) {}

  private async resolve(query: ProductQuery, taxonomy?: Taxonomy) {
    const [tax, plan] = await Promise.all([
      taxonomy ?? this.taxonomy.load(),
      query.search ? this.search.plan(query.search) : null,
    ]);
    return { taxonomy: tax, resolved: resolveQuery(query, tax, plan) };
  }

  /* ─── Listing ─── */

  async list(query: ProductQuery): Promise<Paginated<ProductListItem>> {
    const page = pageRequest(query.page, query.pageSize, {
      pageSize: DEFAULT_PAGE_SIZE,
      maxPageSize: MAX_PAGE_SIZE,
    });
    const { resolved } = await this.resolve(query);
    const where = productWhere(resolved);
    const [[{ total }], rows] = await Promise.all([
      this.prisma.$queryRaw<[{ total: number }]>`
        SELECT count(*)::int AS total FROM products p WHERE ${where}`,
      this.prisma.$queryRaw<Array<{ id: string }>>`
        SELECT p.id FROM products p WHERE ${where}
        ORDER BY ${productOrderBy(query, resolved.search)}
        LIMIT ${page.pageSize} OFFSET ${page.offset}`,
    ]);
    return paginated(await this.listItems(rows.map((r) => r.id)), total, page);
  }

  /** ProductListItem for each id, in the given order (unknown ids are skipped). */
  async listItems(ids: string[]): Promise<ProductListItem[]> {
    if (!ids.length) return [];
    const [rows, catalog] = await Promise.all([
      this.prisma.$queryRaw<ListItemRow[]>`
        SELECT p.id, p.slug, p.name, p.listing_price, p.listing_compare_at_price,
          p.rating_average::float8 AS rating_average, p.rating_count, p.in_stock, p.created_at,
          p.default_variant_id, p.variant_count,
          b.id AS brand_id, b.slug AS brand_slug, b.name AS brand_name,
          (SELECT coalesce(json_agg(json_build_object(
                    'url', i.url, 'alt', i.alt, 'width', i.width, 'height', i.height)
                  ORDER BY i.position, i.id), '[]'::json)
             FROM (SELECT * FROM product_images pi WHERE pi.product_id = p.id
                   ORDER BY pi.position, pi.id LIMIT 2) i) AS images
        FROM products p
        LEFT JOIN brands b ON b.id = p.brand_id AND b.deleted_at IS NULL
        WHERE p.id = ANY(${ids}::uuid[])`,
      this.settings.get('catalog'),
    ]);
    const now = this.clock.now();
    const byId = new Map(rows.map((row) => [row.id, row]));
    return ids.flatMap((id) => {
      const row = byId.get(id);
      return row ? [toListItem(row, now, catalog.newProductDays)] : [];
    });
  }

  /* ─── Lookups for other modules (cart/wishlist sync, review submit) ─── */

  /**
   * Stock of each variant that can be bought now: variant not deleted, product live (active, not
   * deleted, in a visible category) — the mock quote's "available" rule. Others are absent.
   */
  async purchasableVariantStock(variantIds: readonly string[]): Promise<Map<string, number>> {
    const ids = [...new Set(variantIds)];
    if (!ids.length) return new Map();
    const taxonomy = await this.taxonomy.load();
    const rows = await this.prisma.$queryRaw<Array<{ id: string; stock: number }>>`
      SELECT v.id, v.stock FROM product_variants v
      JOIN products p ON p.id = v.product_id
      WHERE v.id = ANY(${ids}::uuid[]) AND v.deleted_at IS NULL
        AND ${liveProducts(taxonomy.visibleIds)}`;
    return new Map(rows.map((row) => [row.id, row.stock]));
  }

  /**
   * Everything pricing needs for each purchasable variant (same rule as
   * purchasableVariantStock). The image is the variant's, else the product's first image.
   */
  async variantsForPricing(variantIds: readonly string[]): Promise<Map<string, PricingVariant>> {
    const ids = [...new Set(variantIds)].filter(isUuid);
    if (!ids.length) return new Map();
    const taxonomy = await this.taxonomy.load();
    const rows = await this.prisma.$queryRaw<
      Array<Omit<PricingVariant, 'image'> & { image: unknown }>
    >`
      SELECT v.id AS "variantId", p.id AS "productId", p.slug AS "productSlug",
        p.name AS "productName", v.name AS "variantName", v.sku, v.price,
        v.compare_at_price AS "compareAtPrice", v.stock,
        coalesce(v.image, (SELECT jsonb_build_object('url', i.url, 'alt', i.alt,
                                   'width', i.width, 'height', i.height)
                             FROM product_images i WHERE i.product_id = p.id
                             ORDER BY i.position, i.id LIMIT 1)) AS image
      FROM product_variants v
      JOIN products p ON p.id = v.product_id
      WHERE v.id = ANY(${ids}::uuid[]) AND v.deleted_at IS NULL
        AND ${liveProducts(taxonomy.visibleIds)}`;
    return new Map(rows.map((row) => [row.variantId, { ...row, image: imageAsset(row.image) }]));
  }

  /** Ids of products that exist and are not deleted (wishlist entries may be hidden ones). */
  async existingProductIds(productIds: readonly string[]): Promise<Set<string>> {
    const ids = [...new Set(productIds)];
    if (!ids.length) return new Set();
    const rows = await this.prisma.product.findMany({
      where: { id: { in: ids }, deletedAt: null },
      select: { id: true },
    });
    return new Set(rows.map((row) => row.id));
  }

  /** The product is shown in the shop (active, not deleted, in a visible category). */
  async isLive(productId: string): Promise<boolean> {
    if (!isUuid(productId)) return false;
    const taxonomy = await this.taxonomy.load();
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT p.id FROM products p
      WHERE p.id = ${productId}::uuid AND ${liveProducts(taxonomy.visibleIds)}`;
    return rows.length > 0;
  }

  /* ─── Facets ─── */

  async facets(query: ProductQuery): Promise<ProductFacets> {
    const { taxonomy, resolved } = await this.resolve(query);
    const where = (skip?: FilterKey) => productWhere(resolved, { skip });

    const [[{ total }], brandRows, [price], categoryRows] = await Promise.all([
      this.prisma.$queryRaw<[{ total: number }]>`
        SELECT count(*)::int AS total FROM products p WHERE ${where()}`,
      // Brand counts ignore the brand filter itself (disjunctive faceting).
      this.prisma.$queryRaw<Array<{ slug: string; name: string; count: number }>>`
        SELECT b.slug, b.name, count(*)::int AS count
        FROM products p JOIN brands b ON b.id = p.brand_id AND b.deleted_at IS NULL
        WHERE ${where('brands')}
        GROUP BY b.id, b.slug, b.name`,
      this.prisma.$queryRaw<[{ min: number | null; max: number | null }]>`
        SELECT min(coalesce(p.listing_price, 0))::int AS min,
               max(coalesce(p.listing_price, 0))::int AS max
        FROM products p WHERE ${where('price')}`,
      // Categories of the products matching the query without attribute filters.
      this.prisma.$queryRaw<Array<{ category_id: string }>>`
        SELECT DISTINCT p.category_id FROM products p
        WHERE ${productWhere(resolved, { ignoreAttributes: true })}`,
    ]);

    const brands: FacetOption[] = brandRows
      .sort((a, b) => a.name.localeCompare(b.name) || a.slug.localeCompare(b.slug))
      .map((b) => ({ value: b.slug, label: b.name, count: b.count }));

    return {
      brands,
      price: { min: price.min ?? 0, max: price.max ?? 0 },
      attributes: await this.attributeFacets(taxonomy, resolved, categoryRows),
      total,
    };
  }

  /**
   * Which attributes to offer: the filterable attributes of the queried category plus those of
   * the categories of matching products (so a parent like "Home & Living" gets its children's
   * filters). Each attribute's counts ignore its own filter.
   */
  private async attributeFacets(
    taxonomy: Taxonomy,
    resolved: ResolvedQuery,
    categoryRows: Array<{ category_id: string }>,
  ): Promise<AttributeFacet[]> {
    const queried = resolved.query.category
      ? taxonomy.categoryBySlug(resolved.query.category)
      : undefined;
    const sources = categoryRows
      .map((row) => taxonomy.category(row.category_id))
      .filter((c) => c !== undefined && c.id !== queried?.id)
      .sort((a, b) => taxonomy.orderOf(a!.id) - taxonomy.orderOf(b!.id));
    const filterable = new Map<string, string>(); // attribute id → code
    for (const category of [...(queried ? [queried] : []), ...sources]) {
      for (const ea of taxonomy.effectiveAttributes(category!)) {
        if (ea.isFilterable) filterable.set(ea.attribute.id, ea.attribute.code);
      }
    }

    const facets = await Promise.all(
      [...filterable.keys()].map(async (attributeId) => {
        const attribute = taxonomy.attributeById.get(attributeId)!;
        const pool = productWhere(resolved, { skip: `attr:${attribute.code}` });
        const counts = await this.prisma.$queryRaw<Array<{ option_id: string; count: number }>>`
          SELECT x.option_id, count(DISTINCT x.product_id)::int AS count
          FROM (
            SELECT pav.product_id, pav.option_id FROM product_attribute_values pav
            WHERE pav.attribute_id = ${attributeId}::uuid AND pav.option_id IS NOT NULL
            UNION ALL
            SELECT pv.product_id, vav.option_id FROM variant_attribute_values vav
            JOIN product_variants pv ON pv.id = vav.variant_id AND pv.deleted_at IS NULL
            WHERE vav.attribute_id = ${attributeId}::uuid AND vav.option_id IS NOT NULL
          ) x
          WHERE x.product_id IN (SELECT p.id FROM products p WHERE ${pool})
          GROUP BY x.option_id`;
        const countByOption = new Map(counts.map((c) => [c.option_id, c.count]));
        const options = attribute.options
          .map((option): FacetOption => ({
            value: option.value,
            label: option.label,
            count: countByOption.get(option.id) ?? 0,
            ...optional('colorHex', option.colorHex),
          }))
          .filter((o) => o.count > 0);
        return options.length
          ? { code: attribute.code, name: attribute.name, type: attribute.type, options }
          : null;
      }),
    );
    return facets.filter((facet): facet is AttributeFacet => facet !== null);
  }

  /* ─── Suggestions ─── */

  async suggestions(term: string | undefined): Promise<SearchSuggestions> {
    const terms = searchTerms(term);
    if (!term || !terms.length || term.trim().length < 2) {
      return { products: [], categories: [], brands: [] };
    }
    const query: ProductQuery = { search: term, sort: 'relevance' };
    const { taxonomy, resolved } = await this.resolve(query);
    const matches = (text: string) => terms.every((t) => text.toLowerCase().includes(t));

    const [ids, brands] = await Promise.all([
      this.prisma.$queryRaw<Array<{ id: string }>>`
        SELECT p.id FROM products p WHERE ${productWhere(resolved)}
        ORDER BY ${productOrderBy(query, resolved.search)}
        LIMIT ${SUGGESTION_LIMITS.products}`,
      this.prisma.brand.findMany({
        where: { deletedAt: null },
        select: { id: true, slug: true, name: true },
      }),
    ]);
    const items = await this.listItems(ids.map((r) => r.id));

    return {
      products: items.map(({ id, slug, name, image, price }) => ({ id, slug, name, image, price })),
      categories: taxonomy.visible
        .filter((c) => matches(c.name))
        .slice(0, SUGGESTION_LIMITS.categories)
        .map((c) => taxonomy.breadcrumb(c)),
      brands: brands
        .filter((b) => matches(b.name))
        .sort((a, b) => a.name.localeCompare(b.name) || a.slug.localeCompare(b.slug))
        .slice(0, SUGGESTION_LIMITS.brands),
    };
  }

  /* ─── Detail ─── */

  async detail(slug: string): Promise<ProductDetail> {
    const taxonomy = await this.taxonomy.load();
    const product = await this.prisma.product.findFirst({
      where: {
        slug,
        status: 'active',
        deletedAt: null,
        categoryId: { in: taxonomy.visibleIds },
      },
      include: {
        brand: true,
        images: { orderBy: [{ position: 'asc' }, { id: 'asc' }] },
        attributeValues: true,
        variants: {
          where: { deletedAt: null },
          orderBy: [{ position: 'asc' }, { id: 'asc' }],
          include: { attributeValues: true },
        },
      },
    });
    const category = product && taxonomy.category(product.categoryId);
    if (!product || !category) throw productNotFound();

    const attributes = toAttributeValues(product.attributeValues, taxonomy.attributes);
    const variants: ProductVariant[] = product.variants.map((v) => ({
      id: v.id,
      productId: v.productId,
      sku: v.sku,
      name: v.name,
      price: v.price,
      compareAtPrice: v.compareAtPrice,
      stock: v.stock,
      attributes: toAttributeValues(v.attributeValues, taxonomy.attributes),
      ...optional('image', imageAsset(v.image)),
      isDefault: v.isDefault,
      position: v.position,
    }));

    const usedIds = new Set([
      ...attributes.map((a) => a.attributeId),
      ...variants.flatMap((v) => v.attributes.map((a) => a.attributeId)),
    ]);
    const variantAxisIds = taxonomy
      .effectiveAttributes(category)
      .filter(
        (ea) =>
          ea.isVariantAxis &&
          variants.some((v) => v.attributes.some((a) => a.attributeId === ea.attributeId)),
      )
      .map((ea) => ea.attributeId);
    const brand = product.brand?.deletedAt
      ? null
      : brandSummary(product.brandId, product.brand?.slug ?? null, product.brand?.name ?? null);

    return {
      id: product.id,
      slug: product.slug,
      name: product.name,
      shortDescription: product.shortDescription,
      description: product.description,
      categoryId: product.categoryId,
      brandId: product.brandId,
      images: product.images.map((i) => ({
        url: i.url,
        alt: i.alt,
        width: i.width,
        height: i.height,
      })),
      attributes,
      variants,
      tags: product.tags,
      ratingAverage: Number(product.ratingAverage),
      ratingCount: product.ratingCount,
      soldCount: product.soldCount,
      isFeatured: product.isFeatured,
      status: product.status,
      ...optional('seo', seoMeta(product.seoTitle, product.seoDescription)),
      createdAt: iso(product.createdAt),
      updatedAt: iso(product.updatedAt),
      brand,
      category: taxonomy.breadcrumb(category),
      breadcrumbs: taxonomy.breadcrumbs(category),
      attributeDefinitions: taxonomy.attributes.filter((a) => usedIds.has(a.id)),
      variantAxisIds,
      specifications: specifications({
        brandName: brand?.name ?? null,
        attributes,
        attributeById: taxonomy.attributeById,
        variantNames: variants.map((v) => v.name),
      }),
    };
  }

  /* ─── Related ─── */

  /** Same parent category's subtree; same category first, then best selling. */
  async related(productId: string, limit = RELATED_DEFAULT_LIMIT): Promise<ProductListItem[]> {
    if (!isUuid(productId)) throw productNotFound();
    const taxonomy = await this.taxonomy.load();
    const [product] = await this.prisma.$queryRaw<Array<{ category_id: string }>>`
      SELECT p.category_id FROM products p
      WHERE p.id = ${productId}::uuid AND ${liveProducts(taxonomy.visibleIds)}`;
    const category = product && taxonomy.category(product.category_id);
    if (!product || !category) throw productNotFound();

    const poolRoot = (category.parentId && taxonomy.category(category.parentId)) || category;
    const take = Math.min(Math.max(0, limit), RELATED_MAX_LIMIT);
    if (!take) return [];
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT p.id FROM products p
      WHERE ${liveProducts(taxonomy.visibleIds)}
        AND p.id <> ${productId}::uuid
        AND p.category_id = ANY(${taxonomy.descendantIds(poolRoot)}::uuid[])
      ORDER BY (p.category_id = ${category.id}::uuid) DESC, p.sold_count DESC,
        p.created_at DESC, p.id
      LIMIT ${take}`;
    return this.listItems(rows.map((r) => r.id));
  }
}
