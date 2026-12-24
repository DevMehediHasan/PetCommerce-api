import { Injectable } from '@nestjs/common';
import { z } from 'zod';

import { imageAsset } from '../../../contract/mappers.js';
import type { CategoryAttribute, ImageAsset } from '../../../contract/types/index.js';
import { AppException } from '../../../core/errors/app-exception.js';
import { ErrorCode } from '../../../core/errors/error-codes.js';
import { uuidItem } from '../../../core/http/query-params.js';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import { type Clock, InjectClock } from '../../../core/time/clock.js';
import { Prisma } from '../../../generated/prisma/client.js';
import { type AuditActor, AuditService } from '../../audit-log/audit.service.js';
import { MediaService, type StoredImage } from '../../media/media.service.js';
import { cacheTags, isValidCacheTag } from '../../revalidation/cache-tags.js';
import { enqueueRevalidation } from '../../revalidation/revalidation-outbox.js';
import { RevalidationService } from '../../revalidation/revalidation.service.js';
import { recomputeProductAggregates } from '../product-aggregates.js';
import { slugify, slugSchema, SlugsService, slugTaken } from '../slugs.service.js';
import {
  fieldError,
  imageInputSchema,
  isUniqueViolation,
  notFound,
  optionalText,
  type Tx,
  versionConflict,
  versionSchema,
} from './admin-catalog.shared.js';

const categoryAttributeSchema = z.object({
  attributeId: uuidItem,
  isFilterable: z.boolean(),
  isVariantAxis: z.boolean(),
  position: z.int().min(0).max(10_000),
});

const fields = {
  name: z.string().trim().min(1, 'Name is required').max(80, 'At most 80 characters'),
  slug: slugSchema.optional(),
  parentId: uuidItem.nullable().optional(),
  description: optionalText(2000),
  image: imageInputSchema.nullable().optional(),
  position: z.int().min(0).max(100_000).optional(),
  isActive: z.boolean().optional(),
  isFeatured: z.boolean().optional(),
  isPetType: z.boolean().optional(),
  seoTitle: optionalText(70),
  seoDescription: optionalText(160),
  attributes: z
    .array(categoryAttributeSchema)
    .max(50)
    .refine((list) => new Set(list.map((a) => a.attributeId)).size === list.length, {
      error: 'An attribute is listed twice',
    })
    .optional(),
};

export const createCategorySchema = z.object(fields);
export const updateCategorySchema = z.object({
  ...fields,
  name: fields.name.optional(),
  version: versionSchema,
});
export type CreateCategoryInput = z.output<typeof createCategorySchema>;
export type UpdateCategoryInput = z.output<typeof updateCategorySchema>;

/** Longest category path (the cache tag `category:{path}` allows 200 characters). */
const MAX_PATH = 200;

export interface AdminCategoryView {
  id: string;
  parentId: string | null;
  slug: string;
  path: string;
  name: string;
  description: string | null;
  image: ImageAsset | null;
  position: number;
  isActive: boolean;
  isFeatured: boolean;
  isPetType: boolean;
  seoTitle: string | null;
  seoDescription: string | null;
  attributes: CategoryAttribute[];
  version: number;
  productCount: number;
  childCount: number;
  createdAt: string;
  updatedAt: string;
}

const viewInclude = {
  attributes: { orderBy: [{ position: 'asc' }, { attributeId: 'asc' }] },
  _count: {
    select: {
      products: { where: { deletedAt: null } },
      children: { where: { deletedAt: null } },
    },
  },
} satisfies Prisma.CategoryInclude;

type ViewRow = Prisma.CategoryGetPayload<{ include: typeof viewInclude }>;

function toView(row: ViewRow): AdminCategoryView {
  return {
    id: row.id,
    parentId: row.parentId,
    slug: row.slug,
    path: row.path,
    name: row.name,
    description: row.description,
    image: imageAsset(row.image),
    position: row.position,
    isActive: row.isActive,
    isFeatured: row.isFeatured,
    isPetType: row.isPetType,
    seoTitle: row.seoTitle,
    seoDescription: row.seoDescription,
    attributes: row.attributes.map((a) => ({
      attributeId: a.attributeId,
      isFilterable: a.isFilterable,
      isVariantAxis: a.isVariantAxis,
      position: a.position,
    })),
    version: row.version,
    productCount: row._count.products,
    childCount: row._count.children,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Audit view: the editable fields only (image by URL). */
function auditView(row: {
  parentId: string | null;
  slug: string;
  path: string;
  name: string;
  description: string | null;
  image: unknown;
  position: number;
  isActive: boolean;
  isFeatured: boolean;
  isPetType: boolean;
  seoTitle: string | null;
  seoDescription: string | null;
  version: number;
}): Record<string, unknown> {
  return {
    parentId: row.parentId,
    slug: row.slug,
    path: row.path,
    name: row.name,
    description: row.description,
    image: imageAsset(row.image)?.url ?? null,
    position: row.position,
    isActive: row.isActive,
    isFeatured: row.isFeatured,
    isPetType: row.isPetType,
    seoTitle: row.seoTitle,
    seoDescription: row.seoDescription,
    version: row.version,
  };
}

/** Size of one category write, reported in the audit row (and for monitoring). */
export interface CategoryWriteStats {
  subtreeCategories: number;
  redirectsWritten: number;
  productsRecomputed: number;
  tagsQueued: number;
}

/**
 * Admin category CRUD. Every category write takes the lock `slugs:category`, so tree changes,
 * path rewrites and path redirects are serialized (two crossing moves: one wins, the other
 * sees the new tree and fails with CATEGORY_CYCLE). The version check, the change, the subtree
 * path rewrite + redirects, the search_vector recompute of the subtree's products, the audit
 * row and the revalidation outbox row are ONE transaction.
 */
@Injectable()
export class AdminCategoriesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly slugs: SlugsService,
    private readonly media: MediaService,
    private readonly audit: AuditService,
    private readonly revalidation: RevalidationService,
    @InjectClock() private readonly clock: Clock,
  ) {}

  async list(): Promise<AdminCategoryView[]> {
    const rows = await this.prisma.category.findMany({
      where: { deletedAt: null },
      include: viewInclude,
      orderBy: [{ path: 'asc' }],
    });
    return rows.map(toView);
  }

  async get(id: string): Promise<AdminCategoryView> {
    const row = await this.prisma.category.findFirst({
      where: { id, deletedAt: null },
      include: viewInclude,
    });
    if (!row) throw notFound('Category');
    return toView(row);
  }

  async create(actor: AuditActor, input: CreateCategoryInput): Promise<AdminCategoryView> {
    const id = await this.write(async (tx) => {
      await this.slugs.lock(tx, 'category');
      const slug = input.slug ?? slugify(input.name);
      if (!slug) throw fieldError('slug', 'Enter a slug (latin letters, digits and hyphens)');
      const parent = input.parentId ? await this.liveCategory(tx, input.parentId) : null;
      if (input.parentId && !parent) throw fieldError('parentId', 'Parent category not found');
      if (await tx.category.findUnique({ where: { slug }, select: { id: true } })) {
        throw slugTaken(slug);
      }
      const path = parent ? `${parent.path}/${slug}` : slug;
      if (path.length > MAX_PATH) throw fieldError('slug', 'The category path is too long');
      await this.slugs.claim(tx, 'category', [path], []);
      if (input.attributes) await this.assertAttributes(tx, input.attributes);
      const image = input.image ? await this.media.attach(tx, input.image, ['category']) : null;
      const row = await tx.category.create({
        data: {
          parentId: parent?.id ?? null,
          slug,
          path,
          name: input.name,
          description: input.description ?? null,
          image: image ?? undefined,
          position: input.position ?? 0,
          isActive: input.isActive ?? true,
          isFeatured: input.isFeatured ?? false,
          isPetType: input.isPetType ?? false,
          seoTitle: input.seoTitle ?? null,
          seoDescription: input.seoDescription ?? null,
        },
      });
      if (input.attributes?.length) {
        await tx.categoryAttribute.createMany({
          data: input.attributes.map((a) => ({ ...a, categoryId: row.id })),
        });
      }
      const tags = [cacheTags.categories, cacheTags.category(path)];
      if (parent) tags.push(cacheTags.category(parent.path));
      await enqueueRevalidation(tx, tags);
      await this.audit.record(tx, actor, {
        action: 'category.created',
        entityType: 'category',
        entityId: row.id,
        after: { ...auditView(row), attributes: input.attributes ?? [] },
      });
      return row.id;
    });
    return this.get(id);
  }

  async update(
    actor: AuditActor,
    id: string,
    input: UpdateCategoryInput,
  ): Promise<AdminCategoryView & { stats: CategoryWriteStats }> {
    const stats = await this.write(async (tx) => {
      await this.slugs.lock(tx, 'category');
      const current = await tx.category.findFirst({
        where: { id, deletedAt: null },
        include: { attributes: true },
      });
      if (!current) throw notFound('Category');
      if (current.version !== input.version) throw versionConflict(current.version);

      // Parent (move) and cycle check — the tree cannot change under us (lock above).
      const parentId = input.parentId !== undefined ? input.parentId : current.parentId;
      const parent = parentId ? await this.liveCategory(tx, parentId) : null;
      if (parentId && !parent) throw fieldError('parentId', 'Parent category not found');
      if (parent && (parent.id === id || parent.path.startsWith(`${current.path}/`))) {
        throw new AppException(
          422,
          ErrorCode.CATEGORY_CYCLE,
          'A category cannot be moved under itself or one of its subcategories.',
        );
      }
      const slug = input.slug ?? current.slug;
      if (slug !== current.slug) {
        const other = await tx.category.findUnique({ where: { slug }, select: { id: true } });
        if (other && other.id !== id) throw slugTaken(slug);
      }
      const path = parent ? `${parent.path}/${slug}` : slug;
      const pathChanged = path !== current.path;
      const parentChanged = (parent?.id ?? null) !== current.parentId;

      // The subtree (the category itself included; soft-deleted rows too, so paths stay unique).
      const subtree = await tx.$queryRaw<Array<{ id: string; path: string; live: boolean }>>`
        SELECT id, path, deleted_at IS NULL AS live FROM categories
        WHERE path = ${current.path} OR starts_with(path, ${`${current.path}/`})
        ORDER BY path`;
      const subtreeIds = subtree.map((row) => row.id);
      const liveRows = subtree.filter((row) => row.live);
      const newPathOf = (old: string) => path + old.slice(current.path.length);

      let redirectsWritten = 0;
      if (pathChanged) {
        const newPaths = subtree.map((row) => newPathOf(row.path));
        if (newPaths.some((p) => p.length > MAX_PATH)) {
          throw fieldError('slug', 'A category path in this subtree would be too long');
        }
        // A new path may be our own old path (taken back) but never another category's.
        await this.slugs.claim(tx, 'category', newPaths, subtreeIds);
        await tx.$executeRaw`
          UPDATE categories SET path = ${path} || substr(path, ${current.path.length + 1})
          WHERE id = ANY(${subtreeIds}::uuid[])`;
        await this.slugs.redirect(
          tx,
          'category',
          liveRows.map((row) => ({ oldKey: row.path, targetId: row.id })),
        );
        redirectsWritten = liveRows.length;
      }

      let image: StoredImage | null | undefined;
      if (input.image !== undefined) {
        image = input.image ? await this.media.attach(tx, input.image, ['category']) : null;
        await this.media.detach(tx, current.image, image ? [image.mediaId] : []);
      }
      if (input.attributes) await this.assertAttributes(tx, input.attributes);

      const updated = await tx.category.update({
        where: { id },
        data: {
          parentId: parent?.id ?? null,
          slug,
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(image !== undefined ? { image: image ?? Prisma.DbNull } : {}),
          ...(input.position !== undefined ? { position: input.position } : {}),
          ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
          ...(input.isFeatured !== undefined ? { isFeatured: input.isFeatured } : {}),
          ...(input.isPetType !== undefined ? { isPetType: input.isPetType } : {}),
          ...(input.seoTitle !== undefined ? { seoTitle: input.seoTitle } : {}),
          ...(input.seoDescription !== undefined ? { seoDescription: input.seoDescription } : {}),
          version: { increment: 1 },
        },
      });
      const oldAttributes = current.attributes.map((a) => ({
        attributeId: a.attributeId,
        isFilterable: a.isFilterable,
        isVariantAxis: a.isVariantAxis,
        position: a.position,
      }));
      const attributesChanged =
        input.attributes !== undefined &&
        JSON.stringify(sortAttributes(input.attributes)) !==
          JSON.stringify(sortAttributes(oldAttributes));
      if (attributesChanged) {
        await tx.categoryAttribute.deleteMany({ where: { categoryId: id } });
        await tx.categoryAttribute.createMany({
          data: input.attributes!.map((a) => ({ ...a, categoryId: id })),
        });
      }

      // Products of the subtree: search text has the names of the category and its ancestors;
      // product pages show breadcrumbs and disappear with an inactive category.
      const nameChanged = updated.name !== current.name;
      const visibilityChanged = updated.isActive !== current.isActive || parentChanged;
      const productsAffected = nameChanged || pathChanged || visibilityChanged;
      const products = productsAffected
        ? await tx.product.findMany({
            where: { categoryId: { in: liveRows.map((row) => row.id) }, deletedAt: null },
            select: { id: true, slug: true, status: true },
            orderBy: { id: 'asc' },
          })
        : [];
      let productsRecomputed = 0;
      if (nameChanged || parentChanged) {
        productsRecomputed = await recomputeProductAggregates(
          tx,
          products.map((p) => p.id),
          { only: 'search' },
        );
      }

      const tags = new Set<string>([cacheTags.categories]);
      for (const row of liveRows) {
        tags.add(cacheTags.category(row.path));
        tags.add(cacheTags.category(newPathOf(row.path)));
      }
      if (current.parentId) {
        const oldParent = await tx.category.findUnique({ where: { id: current.parentId } });
        if (oldParent) tags.add(cacheTags.category(oldParent.path));
      }
      if (parent) tags.add(cacheTags.category(parent.path));
      if (productsAffected || attributesChanged) tags.add(cacheTags.products);
      for (const product of products) {
        if (product.status === 'active') tags.add(cacheTags.product(product.slug));
      }
      const queued = await enqueueRevalidation(
        tx,
        [...tags].filter((tag) => isValidCacheTag(tag)),
      );

      const result: CategoryWriteStats = {
        subtreeCategories: liveRows.length,
        redirectsWritten,
        productsRecomputed,
        tagsQueued: queued.length,
      };
      await this.audit.record(tx, actor, {
        action: 'category.updated',
        entityType: 'category',
        entityId: id,
        before: {
          ...auditView(current),
          ...(attributesChanged ? { attributes: oldAttributes } : {}),
        },
        after: {
          ...auditView(updated),
          ...(attributesChanged ? { attributes: input.attributes } : {}),
          ...(pathChanged ? { movedSubtree: result } : {}),
        },
      });
      return result;
    });
    return { ...(await this.get(id)), stats };
  }

  /** Soft delete: only an empty category (no live children, products or pets). */
  async remove(actor: AuditActor, id: string, version: number): Promise<void> {
    await this.write(async (tx) => {
      await this.slugs.lock(tx, 'category');
      const current = await tx.category.findFirst({ where: { id, deletedAt: null } });
      if (!current) throw notFound('Category');
      if (current.version !== version) throw versionConflict(current.version);
      const [children, products, pets] = await Promise.all([
        tx.category.count({ where: { parentId: id, deletedAt: null } }),
        tx.product.count({ where: { categoryId: id, deletedAt: null } }),
        tx.pet.count({ where: { typeCategoryId: id } }),
      ]);
      if (children) {
        throw new AppException(
          409,
          ErrorCode.CATEGORY_HAS_CHILDREN,
          'Move or delete the subcategories first.',
          { children },
        );
      }
      if (products || pets) {
        throw new AppException(
          409,
          ErrorCode.CATEGORY_HAS_PRODUCTS,
          products
            ? 'Products (drafts and archived ones included) still use this category. Move them first.'
            : 'Customer pets use this pet type; it cannot be deleted.',
          { products, pets },
        );
      }
      const deleted = await tx.category.update({
        where: { id },
        data: { deletedAt: this.clock.now(), version: { increment: 1 } },
      });
      await this.media.detach(tx, current.image);
      const tags = [cacheTags.categories, cacheTags.category(current.path)];
      if (current.parentId) {
        const parent = await tx.category.findUnique({ where: { id: current.parentId } });
        if (parent) tags.push(cacheTags.category(parent.path));
      }
      await enqueueRevalidation(tx, tags);
      await this.audit.record(tx, actor, {
        action: 'category.deleted',
        entityType: 'category',
        entityId: id,
        before: auditView(current),
        after: { deletedAt: deleted.deletedAt, version: deleted.version },
      });
    });
  }

  private liveCategory(tx: Tx, id: string) {
    return tx.category.findFirst({ where: { id, deletedAt: null } });
  }

  private async assertAttributes(tx: Tx, list: ReadonlyArray<{ attributeId: string }>) {
    if (!list.length) return;
    const ids = list.map((a) => a.attributeId);
    const found = await tx.attribute.count({ where: { id: { in: ids } } });
    if (found !== new Set(ids).size) throw fieldError('attributes', 'Unknown attribute');
  }

  /** Runs the write; a unique-index race (slug/path) becomes 409 SLUG_TAKEN. Kicks after commit. */
  private async write<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    let result: T;
    try {
      result = await this.prisma.$transaction(fn, { timeout: 60_000 });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AppException(409, ErrorCode.SLUG_TAKEN, 'This slug or path is already in use.');
      }
      throw error;
    }
    await this.revalidation.kick();
    return result;
  }
}

function sortAttributes<T extends { attributeId: string }>(list: readonly T[]): T[] {
  return [...list].sort((a, b) => a.attributeId.localeCompare(b.attributeId));
}
