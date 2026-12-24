import { Injectable } from '@nestjs/common';
import { z } from 'zod';

import type { AttributeValue, ImageAsset, Paginated } from '../../../contract/types/index.js';
import { imageAsset } from '../../../contract/mappers.js';
import { AppException } from '../../../core/errors/app-exception.js';
import { ErrorCode } from '../../../core/errors/error-codes.js';
import { type PageRequest, paginated } from '../../../core/http/pagination.js';
import { uuidItem } from '../../../core/http/query-params.js';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import { type Clock, InjectClock } from '../../../core/time/clock.js';
import { Prisma } from '../../../generated/prisma/client.js';
import { type AuditActor, AuditService } from '../../audit-log/audit.service.js';
import { MediaService } from '../../media/media.service.js';
import { enqueueRevalidation } from '../../revalidation/revalidation-outbox.js';
import { RevalidationService } from '../../revalidation/revalidation.service.js';
import { SettingsService } from '../../settings/settings.service.js';
import { recomputeProductAggregates } from '../product-aggregates.js';
import { slugify, slugSchema, SlugsService, slugTaken } from '../slugs.service.js';
import { TaxonomyService } from '../taxonomy.js';
import {
  fieldError,
  imageInputSchema,
  isUniqueViolation,
  notFound,
  optionalText,
  type Tx,
  versionSchema,
} from './admin-catalog.shared.js';
import {
  bumpProductVersion,
  type LockedProduct,
  lockVariants,
  plainText,
  productPageTags,
} from './admin-products.shared.js';
import { tagSchema } from './admin-tags.service.js';
import { attributeValuesSchema, toAttributeValues, toValueRows } from './attribute-values.js';

const text = (max: number, label: string) =>
  z
    .string()
    .max(max, `At most ${max} characters`)
    .transform(plainText)
    .pipe(z.string().min(1, `${label} is required`));

const productFields = {
  name: z.string().trim().min(1, 'Name is required').max(150, 'At most 150 characters'),
  slug: slugSchema.optional(),
  shortDescription: text(300, 'Short description'),
  description: text(10_000, 'Description'),
  categoryId: uuidItem,
  brandId: uuidItem.nullable().optional(),
  tags: z
    .array(tagSchema)
    .max(20)
    .refine((list) => new Set(list).size === list.length, { error: 'A tag is listed twice' })
    .optional(),
  isFeatured: z.boolean().optional(),
  seoTitle: optionalText(70),
  seoDescription: optionalText(160),
  attributes: attributeValuesSchema.optional(),
};

/**
 * Strict: unknown keys (price, compareAtPrice, stock, status, …) are a 422, so nobody can slip
 * prices or stock in through the product form.
 */
export const createProductSchema = z.strictObject(productFields);
export const updateProductSchema = z.strictObject({
  version: versionSchema,
  name: productFields.name.optional(),
  slug: productFields.slug,
  shortDescription: productFields.shortDescription.optional(),
  description: productFields.description.optional(),
  categoryId: productFields.categoryId.optional(),
  brandId: productFields.brandId,
  tags: productFields.tags,
  isFeatured: productFields.isFeatured,
  seoTitle: productFields.seoTitle,
  seoDescription: productFields.seoDescription,
  attributes: productFields.attributes,
});
export const statusChangeSchema = z.strictObject({ version: versionSchema });

/** Product images: alt text is required (contract ImageAsset.alt, accessibility). */
const galleryAlt = z
  .string()
  .trim()
  .min(1, 'Alt text is required')
  .max(200, 'Alt text must be at most 200 characters');
const galleryItemSchema = z.union([
  z.strictObject({ id: uuidItem, alt: galleryAlt }),
  z.strictObject({ mediaId: imageInputSchema.shape.mediaId, alt: galleryAlt }),
]);
export const gallerySchema = z.strictObject({
  version: versionSchema,
  images: z.array(galleryItemSchema).max(20),
});

export const productListSchema = z.object({
  q: z.string().trim().max(100).optional(),
  status: z.enum(['active', 'draft', 'archived']).optional(),
  categoryId: uuidItem.optional(),
  brandId: uuidItem.optional(),
  tag: z.string().trim().max(200).optional(),
  inStock: z.boolean().optional(),
  lowStock: z.boolean().optional(),
  sort: z.enum(['newest', 'oldest', 'updated', 'name', 'price_asc', 'price_desc']).optional(),
});
export type ProductListFilters = z.output<typeof productListSchema>;

export type ProductAction = 'publish' | 'unpublish' | 'archive' | 'restore';

/** From → to per action. */
const TRANSITIONS: Record<
  ProductAction,
  { from: LockedProduct['status'][]; to: LockedProduct['status'] }
> = {
  publish: { from: ['draft'], to: 'active' },
  unpublish: { from: ['active'], to: 'draft' },
  archive: { from: ['draft', 'active'], to: 'archived' },
  restore: { from: ['archived'], to: 'draft' },
};

export interface HeldQuantities {
  /** Units in orders still waiting (status pending): already taken out of `stock`. */
  pendingOrders: number;
  /** Of those: unpaid online orders (released again if the payment expires). */
  unpaidOnline: number;
}

export interface AdminVariantView {
  id: string;
  sku: string;
  name: string;
  price: number;
  compareAtPrice: number | null;
  /** Available stock (pending orders already deducted, see `held`). */
  stock: number;
  held: HeldQuantities;
  lowStockThreshold: number | null;
  /** lowStockThreshold, or the store default (settings catalog.lowStockThreshold). */
  effectiveLowStockThreshold: number;
  lowStock: boolean;
  image: ImageAsset | null;
  isDefault: boolean;
  position: number;
  attributes: AttributeValue[];
  createdAt: string;
  updatedAt: string;
}

export interface AdminProductView {
  id: string;
  slug: string;
  name: string;
  shortDescription: string;
  description: string;
  status: 'active' | 'draft' | 'archived';
  category: { id: string; name: string; path: string };
  brand: { id: string; name: string; slug: string } | null;
  tags: string[];
  isFeatured: boolean;
  seoTitle: string | null;
  seoDescription: string | null;
  attributes: AttributeValue[];
  images: Array<ImageAsset & { id: string; position: number }>;
  variants: AdminVariantView[];
  listingPrice: number | null;
  inStock: boolean;
  ratingAverage: number;
  ratingCount: number;
  soldCount: number;
  version: number;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AdminProductListItem {
  id: string;
  slug: string;
  name: string;
  status: 'active' | 'draft' | 'archived';
  category: { id: string; name: string };
  brand: { id: string; name: string } | null;
  image: ImageAsset | null;
  listingPrice: number | null;
  inStock: boolean;
  variantCount: number;
  totalStock: number;
  lowStock: boolean;
  version: number;
  updatedAt: string;
}

const detailInclude = {
  category: { select: { id: true, name: true, path: true } },
  brand: { select: { id: true, name: true, slug: true } },
  attributeValues: { orderBy: [{ attributeId: 'asc' }, { id: 'asc' }] },
  images: { orderBy: [{ position: 'asc' }, { id: 'asc' }] },
  variants: {
    where: { deletedAt: null },
    orderBy: [{ position: 'asc' }, { id: 'asc' }],
    include: { attributeValues: { orderBy: [{ attributeId: 'asc' }, { id: 'asc' }] } },
  },
} satisfies Prisma.ProductInclude;
type DetailRow = Prisma.ProductGetPayload<{ include: typeof detailInclude }>;

/** Editable fields for the audit log. */
function auditView(row: {
  slug: string;
  name: string;
  shortDescription: string;
  description: string;
  categoryId: string;
  brandId: string | null;
  tags: string[];
  status: string;
  isFeatured: boolean;
  seoTitle: string | null;
  seoDescription: string | null;
  version: number;
}): Record<string, unknown> {
  return {
    slug: row.slug,
    name: row.name,
    shortDescription: row.shortDescription,
    description: row.description,
    categoryId: row.categoryId,
    brandId: row.brandId,
    tags: row.tags,
    status: row.status,
    isFeatured: row.isFeatured,
    seoTitle: row.seoTitle,
    seoDescription: row.seoDescription,
    version: row.version,
  };
}

/**
 * Admin products: list, detail, create (always a draft, no variants), edit, publish /
 * unpublish / archive / restore, soft delete, gallery. Every write: optimistic version check,
 * the change, aggregates recompute, audit and revalidation outbox in ONE transaction.
 * Variants and stock: AdminVariantsService.
 */
@Injectable()
export class AdminProductsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly slugs: SlugsService,
    private readonly taxonomy: TaxonomyService,
    private readonly media: MediaService,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
    private readonly revalidation: RevalidationService,
    @InjectClock() private readonly clock: Clock,
  ) {}

  /* ─── Read ─── */

  async list(
    filters: ProductListFilters,
    page: PageRequest,
  ): Promise<Paginated<AdminProductListItem>> {
    const lowDefault = (await this.settings.get('catalog')).lowStockThreshold;
    const and: Prisma.ProductWhereInput[] = [{ deletedAt: null }];
    if (filters.status) and.push({ status: filters.status });
    if (filters.brandId) and.push({ brandId: filters.brandId });
    if (filters.tag) and.push({ tags: { has: filters.tag } });
    if (filters.inStock !== undefined) and.push({ inStock: filters.inStock });
    if (filters.categoryId) {
      const root = await this.prisma.category.findUnique({ where: { id: filters.categoryId } });
      if (!root) return paginated([], 0, page);
      and.push({
        category: { OR: [{ path: root.path }, { path: { startsWith: `${root.path}/` } }] },
      });
    }
    if (filters.q) {
      and.push({
        OR: [
          { name: { contains: filters.q, mode: 'insensitive' } },
          { slug: { contains: filters.q.toLowerCase() } },
          { variants: { some: { sku: { equals: filters.q, mode: 'insensitive' } } } },
        ],
      });
    }
    if (filters.lowStock !== undefined) {
      const low = await this.lowStockProductIds(lowDefault);
      and.push(filters.lowStock ? { id: { in: low } } : { id: { notIn: low } });
    }
    const orderBy: Prisma.ProductOrderByWithRelationInput[] =
      filters.sort === 'oldest'
        ? [{ createdAt: 'asc' }]
        : filters.sort === 'updated'
          ? [{ updatedAt: 'desc' }]
          : filters.sort === 'name'
            ? [{ name: 'asc' }]
            : filters.sort === 'price_asc'
              ? [{ listingPrice: { sort: 'asc', nulls: 'last' } }]
              : filters.sort === 'price_desc'
                ? [{ listingPrice: { sort: 'desc', nulls: 'last' } }]
                : [{ createdAt: 'desc' }];
    const where: Prisma.ProductWhereInput = { AND: and };
    const [rows, total] = await Promise.all([
      this.prisma.product.findMany({
        where,
        orderBy: [...orderBy, { id: 'asc' }],
        skip: page.offset,
        take: page.pageSize,
        include: {
          category: { select: { id: true, name: true } },
          brand: { select: { id: true, name: true } },
          images: { orderBy: [{ position: 'asc' }, { id: 'asc' }], take: 1 },
          variants: {
            where: { deletedAt: null },
            select: { stock: true, lowStockThreshold: true },
          },
        },
      }),
      this.prisma.product.count({ where }),
    ]);
    return paginated(
      rows.map((row) => ({
        id: row.id,
        slug: row.slug,
        name: row.name,
        status: row.status,
        category: row.category,
        brand: row.brand,
        image: imageAsset(row.images[0] ?? null),
        listingPrice: row.listingPrice,
        inStock: row.inStock,
        variantCount: row.variantCount,
        totalStock: row.variants.reduce((sum, v) => sum + v.stock, 0),
        lowStock: row.variants.some((v) => v.stock <= (v.lowStockThreshold ?? lowDefault)),
        version: row.version,
        updatedAt: row.updatedAt.toISOString(),
      })),
      total,
      page,
    );
  }

  private async lowStockProductIds(lowDefault: number): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT DISTINCT product_id AS id FROM product_variants
      WHERE deleted_at IS NULL AND stock <= coalesce(low_stock_threshold, ${lowDefault})`;
    return rows.map((row) => row.id);
  }

  async get(id: string): Promise<AdminProductView> {
    const row = await this.prisma.product.findFirst({
      where: { id, deletedAt: null },
      include: detailInclude,
    });
    if (!row) throw notFound('Product');
    const lowDefault = (await this.settings.get('catalog')).lowStockThreshold;
    const held = await this.heldQuantities(row.variants.map((v) => v.id));
    return toView(row, held, lowDefault);
  }

  /** Units of each variant in pending orders (note e: stock is already net of them). */
  async heldQuantities(variantIds: string[]): Promise<Map<string, HeldQuantities>> {
    if (!variantIds.length) return new Map();
    const rows = await this.prisma.$queryRaw<
      Array<{ variant_id: string; pending: number; unpaid: number }>
    >`
      SELECT oi.variant_id, sum(oi.quantity)::int AS pending,
        coalesce(sum(oi.quantity) FILTER (WHERE o.payment_method <> 'cod'
          AND o.payment_status IN ('unpaid', 'pending', 'failed')), 0)::int AS unpaid
      FROM order_items oi JOIN orders o ON o.id = oi.order_id
      WHERE o.status = 'pending' AND oi.variant_id = ANY(${variantIds}::uuid[])
      GROUP BY oi.variant_id`;
    return new Map(
      rows.map((r) => [r.variant_id, { pendingOrders: r.pending, unpaidOnline: r.unpaid }]),
    );
  }

  /* ─── Create / edit ─── */

  /** Always a draft without variants (editors can do this; variants need products.pricing). */
  async create(actor: AuditActor, input: z.output<typeof createProductSchema>) {
    const id = await this.write(async (tx) => {
      await this.slugs.lock(tx, 'product');
      const slug = input.slug ?? slugify(input.name);
      if (!slug) throw fieldError('slug', 'Enter a slug (latin letters, digits and hyphens)');
      if (await tx.product.findUnique({ where: { slug }, select: { id: true } })) {
        throw slugTaken(slug);
      }
      await this.slugs.claim(tx, 'product', [slug], []);
      await this.assertCategory(tx, input.categoryId);
      if (input.brandId) await this.assertBrand(tx, input.brandId);
      const rows = await toValueRows(tx, 'attributes', input.attributes ?? []);
      const now = this.clock.now();
      const product = await tx.product.create({
        data: {
          slug,
          name: input.name,
          shortDescription: input.shortDescription,
          description: input.description,
          categoryId: input.categoryId,
          brandId: input.brandId ?? null,
          tags: input.tags ?? [],
          isFeatured: input.isFeatured ?? false,
          seoTitle: input.seoTitle ?? null,
          seoDescription: input.seoDescription ?? null,
          status: 'draft',
          createdAt: now,
          updatedAt: now,
        },
      });
      if (rows.length) {
        await tx.productAttributeValue.createMany({
          data: rows.map((r) => ({ ...r, productId: product.id })),
        });
      }
      await recomputeProductAggregates(tx, [product.id]);
      await this.audit.record(tx, actor, {
        action: 'product.created',
        entityType: 'product',
        entityId: product.id,
        after: { ...auditView(product), attributes: input.attributes ?? [] },
      });
      return product.id;
    });
    return this.get(id);
  }

  async update(actor: AuditActor, id: string, input: z.output<typeof updateProductSchema>) {
    await this.write(async (tx) => {
      await this.slugs.lock(tx, 'product');
      const now = this.clock.now();
      const before = await tx.product.findFirst({
        where: { id, deletedAt: null },
        include: { category: true, attributeValues: true },
      });
      if (!before) throw notFound('Product');
      const locked = await bumpProductVersion(tx, id, input.version, now);

      const slug = input.slug ?? before.slug;
      if (slug !== before.slug) {
        const other = await tx.product.findUnique({ where: { slug }, select: { id: true } });
        if (other && other.id !== id) throw slugTaken(slug);
        await this.slugs.changeSlug(tx, 'product', {
          id,
          oldSlug: before.slug,
          newSlug: slug,
          wasPublic: before.publishedAt !== null,
        });
      }
      const category =
        input.categoryId && input.categoryId !== before.categoryId
          ? await this.assertCategory(tx, input.categoryId)
          : before.category;
      if (input.brandId) await this.assertBrand(tx, input.brandId);
      const updated = await tx.product.update({
        where: { id },
        data: {
          slug,
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.shortDescription !== undefined
            ? { shortDescription: input.shortDescription }
            : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.categoryId !== undefined ? { categoryId: input.categoryId } : {}),
          ...(input.brandId !== undefined ? { brandId: input.brandId } : {}),
          ...(input.tags !== undefined ? { tags: input.tags } : {}),
          ...(input.isFeatured !== undefined ? { isFeatured: input.isFeatured } : {}),
          ...(input.seoTitle !== undefined ? { seoTitle: input.seoTitle } : {}),
          ...(input.seoDescription !== undefined ? { seoDescription: input.seoDescription } : {}),
        },
      });
      if (input.attributes) {
        const rows = await toValueRows(tx, 'attributes', input.attributes);
        await tx.productAttributeValue.deleteMany({ where: { productId: id } });
        if (rows.length) {
          await tx.productAttributeValue.createMany({
            data: rows.map((r) => ({ ...r, productId: id })),
          });
        }
      }
      // search_vector (name, brand, category, tags) and the rest, in this transaction.
      await recomputeProductAggregates(tx, [id]);
      if (locked.status === 'active') {
        await enqueueRevalidation(
          tx,
          productPageTags(
            [before.slug, slug],
            [before.category.path, category.path],
            before.brandId !== updated.brandId,
          ),
        );
      }
      await this.audit.record(tx, actor, {
        action: 'product.updated',
        entityType: 'product',
        entityId: id,
        before: {
          ...auditView(before),
          ...(input.attributes ? { attributes: toAttributeValues(before.attributeValues) } : {}),
        },
        after: {
          ...auditView(updated),
          ...(input.attributes ? { attributes: input.attributes } : {}),
        },
      });
    });
    return this.get(id);
  }

  /**
   * publish (draft → active, checks), unpublish (active → draft), archive (draft/active →
   * archived), restore (archived → draft). Variants are locked first: an order placing one of
   * them right now either commits before (its pending order stays) or sees the new status
   * after its variant lock and gets CART_CHANGED.
   */
  async changeStatus(actor: AuditActor, id: string, action: ProductAction, version: number) {
    await this.write(async (tx) => {
      await lockVariants(tx, id);
      const now = this.clock.now();
      const locked = await bumpProductVersion(tx, id, version, now);
      const rule = TRANSITIONS[action];
      if (!rule.from.includes(locked.status)) {
        throw new AppException(
          409,
          ErrorCode.CONFLICT,
          `A ${locked.status} product cannot be ${action === 'restore' ? 'restored' : `${action}ed`}.`,
          { status: locked.status },
        );
      }
      if (action === 'publish') await this.assertPublishable(tx, id);
      await tx.product.update({
        where: { id },
        data: {
          status: rule.to,
          ...(action === 'publish' && !locked.publishedAt ? { publishedAt: now } : {}),
        },
      });
      if (locked.status === 'active' || rule.to === 'active') {
        const category = await tx.category.findUniqueOrThrow({ where: { id: locked.categoryId } });
        await enqueueRevalidation(
          tx,
          productPageTags([locked.slug], [category.path], locked.brandId !== null),
        );
      }
      await this.audit.record(tx, actor, {
        action: `product.${action === 'publish' ? 'published' : action === 'unpublish' ? 'unpublished' : action === 'archive' ? 'archived' : 'restored'}`,
        entityType: 'product',
        entityId: id,
        before: { status: locked.status, version },
        after: { status: rule.to, version: locked.version },
      });
    });
    return this.get(id);
  }

  /** 422 PRODUCT_NOT_PUBLISHABLE with every reason at once. */
  private async assertPublishable(tx: Tx, id: string): Promise<void> {
    const product = await tx.product.findUniqueOrThrow({
      where: { id },
      include: {
        variants: { where: { deletedAt: null }, select: { price: true } },
        _count: { select: { images: true } },
      },
    });
    const reasons: string[] = [];
    if (!product.variants.length) reasons.push('Add at least one variant.');
    if (product.variants.some((v) => v.price <= 0)) reasons.push('Every variant needs a price.');
    if (!product._count.images) reasons.push('Add at least one image.');
    const taxonomy = await this.taxonomy.load();
    if (!taxonomy.category(product.categoryId)) {
      reasons.push('The category (or one of its parents) is inactive or deleted.');
    }
    if (reasons.length) {
      throw new AppException(
        422,
        ErrorCode.PRODUCT_NOT_PUBLISHABLE,
        'This product cannot be published yet.',
        { reasons },
      );
    }
  }

  /** Soft delete of a draft or archived product (slug stays reserved; orders keep snapshots). */
  async remove(actor: AuditActor, id: string, version: number): Promise<void> {
    await this.write(async (tx) => {
      await lockVariants(tx, id);
      const now = this.clock.now();
      const locked = await bumpProductVersion(tx, id, version, now);
      if (locked.status === 'active') {
        throw new AppException(
          409,
          ErrorCode.CONFLICT,
          'Unpublish or archive the product before deleting it.',
          { status: locked.status },
        );
      }
      await tx.product.update({ where: { id }, data: { deletedAt: now } });
      await this.audit.record(tx, actor, {
        action: 'product.deleted',
        entityType: 'product',
        entityId: id,
        before: { status: locked.status, version },
        after: { deletedAt: now, version: locked.version },
      });
    });
  }

  /**
   * PUT gallery: the full ordered list. Existing images by `id`, new uploads by `mediaId`
   * (purpose product). Removed uploads start their 7-day grace. An image a variant shows
   * cannot be removed; an active product keeps at least one image.
   */
  async setGallery(actor: AuditActor, id: string, input: z.output<typeof gallerySchema>) {
    await this.write(async (tx) => {
      const now = this.clock.now();
      const locked = await bumpProductVersion(tx, id, input.version, now);
      const current = await tx.productImage.findMany({
        where: { productId: id },
        orderBy: [{ position: 'asc' }, { id: 'asc' }],
      });
      const byId = new Map(current.map((image) => [image.id, image]));
      const next: Array<{
        url: string;
        alt: string;
        width: number;
        height: number;
        mediaId: string | null;
      }> = [];
      for (const [index, item] of input.images.entries()) {
        if ('id' in item) {
          const existing = byId.get(item.id);
          if (!existing) throw fieldError(`images.${index}.id`, 'Not an image of this product');
          next.push({ ...existing, alt: item.alt });
        } else {
          const stored = await this.media.attach(tx, item, ['product']);
          next.push(stored);
        }
      }
      const urls = new Set(next.map((image) => image.url));
      if (urls.size !== next.length) throw fieldError('images', 'An image is listed twice');
      if (locked.status === 'active' && !next.length) {
        throw new AppException(
          422,
          ErrorCode.PRODUCT_NOT_PUBLISHABLE,
          'A published product needs at least one image.',
          { reasons: ['Add at least one image.'] },
        );
      }
      const variants = await tx.productVariant.findMany({
        where: { productId: id, deletedAt: null },
        select: { sku: true, image: true },
      });
      for (const variant of variants) {
        const url = imageAsset(variant.image)?.url;
        if (url && !urls.has(url)) {
          throw fieldError('images', `Variant ${variant.sku} shows an image you removed`);
        }
      }
      await tx.productImage.deleteMany({ where: { productId: id } });
      if (next.length) {
        await tx.productImage.createMany({
          data: next.map((image, position) => ({
            productId: id,
            url: image.url,
            alt: image.alt,
            width: image.width,
            height: image.height,
            mediaId: image.mediaId,
            position,
            createdAt: now,
          })),
        });
      }
      const kept = next.flatMap((image) => (image.mediaId ? [image.mediaId] : []));
      for (const image of current) {
        if (image.mediaId && !kept.includes(image.mediaId)) {
          await this.media.detach(tx, { mediaId: image.mediaId });
        }
      }
      if (locked.status === 'active') {
        const category = await tx.category.findUniqueOrThrow({ where: { id: locked.categoryId } });
        await enqueueRevalidation(tx, productPageTags([locked.slug], [category.path]));
      }
      await this.audit.record(tx, actor, {
        action: 'product.gallery_updated',
        entityType: 'product',
        entityId: id,
        before: { images: current.map((image) => image.url), version: input.version },
        after: { images: next.map((image) => image.url), version: locked.version },
      });
    });
    return this.get(id);
  }

  private async assertCategory(tx: Tx, categoryId: string) {
    const category = await tx.category.findFirst({ where: { id: categoryId, deletedAt: null } });
    if (!category) throw fieldError('categoryId', 'Category not found');
    return category;
  }

  private async assertBrand(tx: Tx, brandId: string) {
    const brand = await tx.brand.findFirst({ where: { id: brandId, deletedAt: null } });
    if (!brand) throw fieldError('brandId', 'Brand not found');
  }

  private async write<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    let result: T;
    try {
      result = await this.prisma.$transaction(fn, { maxWait: 10_000, timeout: 30_000 });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AppException(409, ErrorCode.SLUG_TAKEN, 'This slug is already in use.');
      }
      throw error;
    }
    await this.revalidation.kick();
    return result;
  }
}

export function toVariantView(
  variant: DetailRow['variants'][number],
  held: HeldQuantities | undefined,
  lowDefault: number,
): AdminVariantView {
  const effective = variant.lowStockThreshold ?? lowDefault;
  return {
    id: variant.id,
    sku: variant.sku,
    name: variant.name,
    price: variant.price,
    compareAtPrice: variant.compareAtPrice,
    stock: variant.stock,
    held: held ?? { pendingOrders: 0, unpaidOnline: 0 },
    lowStockThreshold: variant.lowStockThreshold,
    effectiveLowStockThreshold: effective,
    lowStock: variant.stock <= effective,
    image: imageAsset(variant.image),
    isDefault: variant.isDefault,
    position: variant.position,
    attributes: toAttributeValues(variant.attributeValues),
    createdAt: variant.createdAt.toISOString(),
    updatedAt: variant.updatedAt.toISOString(),
  };
}

function toView(
  row: DetailRow,
  held: Map<string, HeldQuantities>,
  lowDefault: number,
): AdminProductView {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    shortDescription: row.shortDescription,
    description: row.description,
    status: row.status,
    category: row.category,
    brand: row.brand,
    tags: row.tags,
    isFeatured: row.isFeatured,
    seoTitle: row.seoTitle,
    seoDescription: row.seoDescription,
    attributes: toAttributeValues(row.attributeValues),
    images: row.images.map((image) => ({
      id: image.id,
      url: image.url,
      alt: image.alt,
      width: image.width,
      height: image.height,
      position: image.position,
    })),
    variants: row.variants.map((v) => toVariantView(v, held.get(v.id), lowDefault)),
    listingPrice: row.listingPrice,
    inStock: row.inStock,
    ratingAverage: Number(row.ratingAverage),
    ratingCount: row.ratingCount,
    soldCount: row.soldCount,
    version: row.version,
    publishedAt: row.publishedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
