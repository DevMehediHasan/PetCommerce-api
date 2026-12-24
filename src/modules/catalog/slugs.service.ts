import { Injectable } from '@nestjs/common';
import { z } from 'zod';

import { AppException } from '../../core/errors/app-exception.js';
import { ErrorCode } from '../../core/errors/error-codes.js';
import { lockKey } from '../../core/prisma/locks.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { TaxonomyService } from './taxonomy.js';

export type SlugEntityType = 'product' | 'category' | 'brand' | 'blog_post';

/** Lowercase latin letters, digits and single hyphens ("royal-canin-mini-adult"). */
export const slugSchema = z
  .string()
  .trim()
  .min(1, 'Slug is required')
  .max(120, 'Slug must be at most 120 characters')
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Use lowercase letters, digits and single hyphens');

/** "Royal Canin — Mini Adult" → "royal-canin-mini-adult"; "" when nothing latin is left. */
export function slugify(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120)
    .replace(/-+$/, '');
}

export const slugTaken = (key: string, kind: 'slug' | 'path' = 'slug') =>
  new AppException(
    409,
    ErrorCode.SLUG_TAKEN,
    kind === 'path'
      ? `The URL path "${key}" is in use or reserved by a redirect. Choose another slug.`
      : `The slug "${key}" is in use or reserved by a redirect. Choose another one.`,
    { [kind]: key },
  );

export interface ResolvedSlug {
  type: SlugEntityType;
  /** Current slug (for a category: its slug; the URL uses `path`). */
  slug: string;
  path?: string;
}

/**
 * Slug reservations and old-slug redirects (slug_redirects; categories keep their full PATH as
 * the key). Rules (approved B5a):
 * - a new slug/path is refused when an active entity has it (soft-deleted ones included) or a
 *   redirect of the same entity type points to ANOTHER entity;
 * - an entity may take back its own old slug/path: that redirect row is deleted;
 * - a redirect points at target_id (never at a slug), so redirects never chain or loop;
 * - a product that was never public gets no redirect (note c).
 *
 * Every slug write of one entity type runs under the lock `slugs:<type>` (callers take it with
 * lock()), so a redirect insert and a concurrent claim of the same slug cannot interleave.
 */
@Injectable()
export class SlugsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly taxonomy: TaxonomyService,
  ) {}

  lock(tx: Prisma.TransactionClient, type: SlugEntityType): Promise<void> {
    return lockKey(tx, `slugs:${type}`);
  }

  /**
   * Makes `keys` usable by `ownerIds` (the entity, or a category subtree): redirects of one of
   * them are removed, a redirect of anyone else → 409 SLUG_TAKEN. Call under lock().
   */
  async claim(
    tx: Prisma.TransactionClient,
    type: SlugEntityType,
    keys: readonly string[],
    ownerIds: readonly string[],
  ): Promise<void> {
    if (!keys.length) return;
    const rows = await tx.slugRedirect.findMany({
      where: { entityType: type, oldSlug: { in: [...keys] } },
      select: { id: true, oldSlug: true, targetId: true },
      orderBy: { oldSlug: 'asc' },
    });
    const foreign = rows.find((row) => !ownerIds.includes(row.targetId));
    if (foreign) throw slugTaken(foreign.oldSlug, type === 'category' ? 'path' : 'slug');
    if (rows.length) {
      await tx.slugRedirect.deleteMany({ where: { id: { in: rows.map((row) => row.id) } } });
    }
  }

  /** old slug/path → target, one row each; re-pointed if the key already redirects (stale). */
  async redirect(
    tx: Prisma.TransactionClient,
    type: SlugEntityType,
    pairs: ReadonlyArray<{ oldKey: string; targetId: string }>,
  ): Promise<void> {
    if (!pairs.length) return;
    const oldKeys = pairs.map((pair) => pair.oldKey);
    const targets = pairs.map((pair) => pair.targetId);
    await tx.$executeRaw`
      INSERT INTO slug_redirects (entity_type, old_slug, target_id)
      SELECT ${type}::slug_entity, u.old_slug, u.target_id
      FROM unnest(${oldKeys}::text[], ${targets}::uuid[]) AS u(old_slug, target_id)
      ON CONFLICT (entity_type, old_slug) DO UPDATE SET target_id = EXCLUDED.target_id`;
  }

  /**
   * Slug change of a product/brand/blog post (call under lock()): the new slug must be free (a
   * redirect of this entity is taken back), and the old slug redirects here — unless the entity
   * was never public (a draft that was never published has no URL anyone could have saved).
   */
  async changeSlug(
    tx: Prisma.TransactionClient,
    type: Exclude<SlugEntityType, 'category'>,
    change: { id: string; oldSlug: string; newSlug: string; wasPublic: boolean },
  ): Promise<{ redirected: boolean }> {
    if (change.newSlug === change.oldSlug) return { redirected: false };
    await this.claim(tx, type, [change.newSlug], [change.id]);
    if (!change.wasPublic) return { redirected: false };
    await this.redirect(tx, type, [{ oldKey: change.oldSlug, targetId: change.id }]);
    return { redirected: true };
  }

  /**
   * GET /slug-redirects/resolve: where an old (or current) slug/path lives now, if publicly
   * visible. A live entity with this exact slug/path wins over a redirect.
   */
  async resolve(type: SlugEntityType, key: string): Promise<ResolvedSlug | null> {
    if (type === 'category') {
      const taxonomy = await this.taxonomy.load();
      const live = taxonomy.categoryByPath(key);
      if (live) return { type, slug: live.slug, path: live.path };
      const target = await this.target(type, key);
      const category = target ? taxonomy.category(target) : undefined;
      return category ? { type, slug: category.slug, path: category.path } : null;
    }
    const live = await this.liveSlug(type, { slug: key });
    if (live) return { type, slug: live };
    const target = await this.target(type, key);
    const slug = target ? await this.liveSlug(type, { id: target }) : null;
    return slug ? { type, slug } : null;
  }

  private async target(type: SlugEntityType, key: string): Promise<string | null> {
    const row = await this.prisma.slugRedirect.findUnique({
      where: { entityType_oldSlug: { entityType: type, oldSlug: key } },
      select: { targetId: true },
    });
    return row?.targetId ?? null;
  }

  /** The current slug of a publicly visible entity, or null. */
  private async liveSlug(
    type: Exclude<SlugEntityType, 'category'>,
    where: { id: string } | { slug: string },
  ): Promise<string | null> {
    if (type === 'product') {
      const row = await this.prisma.product.findFirst({
        where: { ...where, status: 'active', deletedAt: null },
        select: { slug: true, categoryId: true },
      });
      if (!row) return null;
      // Hidden with its category (inactive/deleted category or ancestor).
      const taxonomy = await this.taxonomy.load();
      return taxonomy.category(row.categoryId) ? row.slug : null;
    }
    if (type === 'brand') {
      const row = await this.prisma.brand.findFirst({
        where: { ...where, deletedAt: null },
        select: { slug: true },
      });
      return row?.slug ?? null;
    }
    const row = await this.prisma.blogPost.findFirst({
      where: { ...where, status: 'published', deletedAt: null },
      select: { slug: true },
    });
    return row?.slug ?? null;
  }
}
