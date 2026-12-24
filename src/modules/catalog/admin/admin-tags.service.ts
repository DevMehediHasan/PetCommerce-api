import { Injectable } from '@nestjs/common';
import { z } from 'zod';

import { lockKey } from '../../../core/prisma/locks.js';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import { type Clock, InjectClock } from '../../../core/time/clock.js';
import { type AuditActor, AuditService } from '../../audit-log/audit.service.js';
import { cacheTags, isValidCacheTag } from '../../revalidation/cache-tags.js';
import { enqueueRevalidation } from '../../revalidation/revalidation-outbox.js';
import { RevalidationService } from '../../revalidation/revalidation.service.js';
import { recomputeProductAggregates } from '../product-aggregates.js';
import { notFound, type Tx } from './admin-catalog.shared.js';

/** Product tags are lowercase kebab words ("best-seller"), like the frontend mock. */
export const tagSchema = z
  .string()
  .trim()
  .min(1, 'Tag is required')
  .max(40, 'At most 40 characters')
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Use lowercase letters, digits and single hyphens');

/** An existing tag to change (may predate the format rule, so only length is checked). */
export const existingTagSchema = z.string().trim().min(1).max(200);

export const renameTagSchema = z
  .object({ from: existingTagSchema, to: tagSchema })
  .refine((value) => value.from !== value.to, { error: 'The new name is the same', path: ['to'] });

export interface TagView {
  tag: string;
  /** Products (not deleted) with the tag. */
  count: number;
}

export interface TagChangeResult {
  products: number;
  /** Rename only: the new name already existed on some product (the tags merged). */
  merged?: boolean;
}

/**
 * Tags live in products.tags (text[]), no table. Rename/merge/delete rewrite the array of every
 * product that has the tag, IN ONE STATEMENT per product row (reads the row's current array
 * under its row lock, so a parallel change to another tag of the same product is kept), lock
 * rows in id order (no deadlock with another tag change), bump products.version (a product edit
 * form loaded before the rename gets 409 VERSION_CONFLICT instead of writing the old tag back),
 * recompute search_vector and write audit + revalidation in the same transaction.
 */
@Injectable()
export class AdminTagsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly revalidation: RevalidationService,
    @InjectClock() private readonly clock: Clock,
  ) {}

  async list(q: string | undefined, limit = 200): Promise<TagView[]> {
    const pattern = q ? `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
    return this.prisma.$queryRaw<TagView[]>`
      SELECT t AS tag, count(*)::int AS count
      FROM products p, unnest(p.tags) AS t
      WHERE p.deleted_at IS NULL AND (${pattern}::text IS NULL OR t ILIKE ${pattern})
      GROUP BY t
      ORDER BY count(*) DESC, t
      LIMIT ${limit}`;
  }

  /** Rename `from` to `to`; when `to` already exists this is a merge (no duplicates). */
  async rename(actor: AuditActor, from: string, to: string): Promise<TagChangeResult> {
    return this.change(actor, from, async (tx, ids, now) => {
      const [existing] = await tx.$queryRaw<Array<{ merged: boolean }>>`
        SELECT EXISTS (SELECT 1 FROM products WHERE deleted_at IS NULL AND ${to} = ANY(tags))
          AS merged`;
      // array_replace then drop repeats, keeping each tag's first position.
      const rows = await tx.$queryRaw<Array<{ slug: string; status: string }>>`
        UPDATE products p SET
          tags = ARRAY(
            SELECT u.t FROM unnest(array_replace(p.tags, ${from}, ${to})) WITH ORDINALITY u(t, o)
            GROUP BY u.t ORDER BY min(u.o)),
          version = version + 1,
          updated_at = ${now}
        WHERE p.id = ANY(${ids}::uuid[])
        RETURNING p.slug, p.status::text AS status`;
      return { rows, audit: { from, to, merged: existing!.merged }, merged: existing!.merged };
    });
  }

  /** Removes the tag from every product. */
  async remove(actor: AuditActor, tag: string): Promise<TagChangeResult> {
    return this.change(actor, tag, async (tx, ids, now) => {
      const rows = await tx.$queryRaw<Array<{ slug: string; status: string }>>`
        UPDATE products p SET
          tags = array_remove(p.tags, ${tag}),
          version = version + 1,
          updated_at = ${now}
        WHERE p.id = ANY(${ids}::uuid[])
        RETURNING p.slug, p.status::text AS status`;
      return { rows, audit: { tag } };
    });
  }

  private async change(
    actor: AuditActor,
    tag: string,
    apply: (
      tx: Tx,
      ids: string[],
      now: Date,
    ) => Promise<{
      rows: Array<{ slug: string; status: string }>;
      audit: Record<string, unknown>;
      merged?: boolean;
    }>,
  ): Promise<TagChangeResult> {
    const result = await this.prisma.$transaction(
      async (tx) => {
        // One tag change at a time (the audit's "merged" and counts stay exact).
        await lockKey(tx, 'tags');
        const locked = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM products
          WHERE deleted_at IS NULL AND ${tag} = ANY(tags)
          ORDER BY id
          FOR NO KEY UPDATE`;
        if (!locked.length) throw notFound('Tag');
        const ids = locked.map((row) => row.id);
        const outcome = await apply(tx, ids, this.clock.now());
        await recomputeProductAggregates(tx, ids, { only: 'search' });
        const tags = new Set<string>([cacheTags.products]);
        for (const row of outcome.rows) {
          if (row.status === 'active') tags.add(cacheTags.product(row.slug));
        }
        await enqueueRevalidation(
          tx,
          [...tags].filter((t) => isValidCacheTag(t)),
        );
        const action = outcome.merged !== undefined ? 'tag.renamed' : 'tag.deleted';
        await this.audit.record(tx, actor, {
          action,
          entityType: 'tag',
          after: { ...outcome.audit, products: ids.length },
        });
        return {
          products: ids.length,
          ...(outcome.merged !== undefined ? { merged: outcome.merged } : {}),
        };
      },
      { timeout: 60_000 },
    );
    await this.revalidation.kick();
    return result;
  }
}
