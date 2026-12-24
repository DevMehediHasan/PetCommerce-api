import { Injectable } from '@nestjs/common';
import { z } from 'zod';

import { imageAsset } from '../../../contract/mappers.js';
import type { ImageAsset } from '../../../contract/types/index.js';
import { AppException } from '../../../core/errors/app-exception.js';
import { ErrorCode } from '../../../core/errors/error-codes.js';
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

const fields = {
  name: z.string().trim().min(1, 'Name is required').max(80, 'At most 80 characters'),
  slug: slugSchema.optional(),
  logo: imageInputSchema.nullable().optional(),
  description: optionalText(2000),
  isFeatured: z.boolean().optional(),
};
export const createBrandSchema = z.object(fields);
export const updateBrandSchema = z.object({
  ...fields,
  name: fields.name.optional(),
  version: versionSchema,
});

export interface AdminBrandView {
  id: string;
  slug: string;
  name: string;
  logo: ImageAsset | null;
  description: string | null;
  isFeatured: boolean;
  version: number;
  productCount: number;
  createdAt: string;
  updatedAt: string;
}

const viewInclude = {
  _count: { select: { products: { where: { deletedAt: null } } } },
} satisfies Prisma.BrandInclude;
type ViewRow = Prisma.BrandGetPayload<{ include: typeof viewInclude }>;

function toView(row: ViewRow): AdminBrandView {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    logo: imageAsset(row.logo),
    description: row.description,
    isFeatured: row.isFeatured,
    version: row.version,
    productCount: row._count.products,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function auditView(row: {
  slug: string;
  name: string;
  logo: unknown;
  description: string | null;
  isFeatured: boolean;
  version: number;
}): Record<string, unknown> {
  return {
    slug: row.slug,
    name: row.name,
    logo: imageAsset(row.logo)?.url ?? null,
    description: row.description,
    isFeatured: row.isFeatured,
    version: row.version,
  };
}

/**
 * Admin brand CRUD. Writes take `slugs:brand`; version check, change, old-slug redirect,
 * search_vector recompute of the brand's products (brand name is searchable), audit and
 * revalidation outbox row commit together.
 */
@Injectable()
export class AdminBrandsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly slugs: SlugsService,
    private readonly media: MediaService,
    private readonly audit: AuditService,
    private readonly revalidation: RevalidationService,
    @InjectClock() private readonly clock: Clock,
  ) {}

  async list(): Promise<AdminBrandView[]> {
    const rows = await this.prisma.brand.findMany({
      where: { deletedAt: null },
      include: viewInclude,
      orderBy: [{ name: 'asc' }, { slug: 'asc' }],
    });
    return rows.map(toView);
  }

  async get(id: string): Promise<AdminBrandView> {
    const row = await this.prisma.brand.findFirst({
      where: { id, deletedAt: null },
      include: viewInclude,
    });
    if (!row) throw notFound('Brand');
    return toView(row);
  }

  async create(actor: AuditActor, input: z.output<typeof createBrandSchema>) {
    const id = await this.write(async (tx) => {
      await this.slugs.lock(tx, 'brand');
      const slug = input.slug ?? slugify(input.name);
      if (!slug) throw fieldError('slug', 'Enter a slug (latin letters, digits and hyphens)');
      if (await tx.brand.findUnique({ where: { slug }, select: { id: true } })) {
        throw slugTaken(slug);
      }
      await this.slugs.claim(tx, 'brand', [slug], []);
      const logo = input.logo ? await this.media.attach(tx, input.logo, ['brand']) : null;
      const row = await tx.brand.create({
        data: {
          slug,
          name: input.name,
          logo: logo ?? undefined,
          description: input.description ?? null,
          isFeatured: input.isFeatured ?? false,
        },
      });
      await enqueueRevalidation(tx, [cacheTags.brands]);
      await this.audit.record(tx, actor, {
        action: 'brand.created',
        entityType: 'brand',
        entityId: row.id,
        after: auditView(row),
      });
      return row.id;
    });
    return this.get(id);
  }

  async update(actor: AuditActor, id: string, input: z.output<typeof updateBrandSchema>) {
    await this.write(async (tx) => {
      await this.slugs.lock(tx, 'brand');
      const current = await tx.brand.findFirst({ where: { id, deletedAt: null } });
      if (!current) throw notFound('Brand');
      if (current.version !== input.version) throw versionConflict(current.version);
      const slug = input.slug ?? current.slug;
      if (slug !== current.slug) {
        const other = await tx.brand.findUnique({ where: { slug }, select: { id: true } });
        if (other && other.id !== id) throw slugTaken(slug);
        // A brand page is public as soon as the brand exists.
        await this.slugs.changeSlug(tx, 'brand', {
          id,
          oldSlug: current.slug,
          newSlug: slug,
          wasPublic: true,
        });
      }
      let logo: StoredImage | null | undefined;
      if (input.logo !== undefined) {
        logo = input.logo ? await this.media.attach(tx, input.logo, ['brand']) : null;
        await this.media.detach(tx, current.logo, logo ? [logo.mediaId] : []);
      }
      const updated = await tx.brand.update({
        where: { id },
        data: {
          slug,
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(logo !== undefined ? { logo: logo ?? Prisma.DbNull } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.isFeatured !== undefined ? { isFeatured: input.isFeatured } : {}),
          version: { increment: 1 },
        },
      });
      // Product pages and cards show the brand (name, slug, logo); search has its name.
      const nameChanged = updated.name !== current.name;
      const shownChanged =
        nameChanged ||
        slug !== current.slug ||
        JSON.stringify(updated.logo) !== JSON.stringify(current.logo);
      const tags = new Set<string>([cacheTags.brands]);
      if (shownChanged) {
        const products = await this.productsOf(tx, id);
        if (nameChanged) {
          await recomputeProductAggregates(
            tx,
            products.map((p) => p.id),
            { only: 'search' },
          );
        }
        tags.add(cacheTags.products);
        for (const p of products) if (p.status === 'active') tags.add(cacheTags.product(p.slug));
      }
      await enqueueRevalidation(
        tx,
        [...tags].filter((tag) => isValidCacheTag(tag)),
      );
      await this.audit.record(tx, actor, {
        action: 'brand.updated',
        entityType: 'brand',
        entityId: id,
        before: auditView(current),
        after: auditView(updated),
      });
    });
    return this.get(id);
  }

  /** Soft delete; refused while any product (drafts and archived included) uses the brand. */
  async remove(actor: AuditActor, id: string, version: number): Promise<void> {
    await this.write(async (tx) => {
      await this.slugs.lock(tx, 'brand');
      const current = await tx.brand.findFirst({ where: { id, deletedAt: null } });
      if (!current) throw notFound('Brand');
      if (current.version !== version) throw versionConflict(current.version);
      const products = await tx.product.count({ where: { brandId: id, deletedAt: null } });
      if (products) {
        throw new AppException(
          409,
          ErrorCode.BRAND_IN_USE,
          'Products (drafts and archived ones included) still use this brand.',
          { products },
        );
      }
      const deleted = await tx.brand.update({
        where: { id },
        data: { deletedAt: this.clock.now(), version: { increment: 1 } },
      });
      await this.media.detach(tx, current.logo);
      await enqueueRevalidation(tx, [cacheTags.brands]);
      await this.audit.record(tx, actor, {
        action: 'brand.deleted',
        entityType: 'brand',
        entityId: id,
        before: auditView(current),
        after: { deletedAt: deleted.deletedAt, version: deleted.version },
      });
    });
  }

  private productsOf(tx: Tx, brandId: string) {
    return tx.product.findMany({
      where: { brandId, deletedAt: null },
      select: { id: true, slug: true, status: true },
      orderBy: { id: 'asc' },
    });
  }

  private async write<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    let result: T;
    try {
      result = await this.prisma.$transaction(fn, { timeout: 60_000 });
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
