import { Injectable } from '@nestjs/common';
import { z } from 'zod';

import { iso } from '../../../contract/mappers.js';
import type { Paginated } from '../../../contract/types/index.js';
import { AppException } from '../../../core/errors/app-exception.js';
import { ErrorCode } from '../../../core/errors/error-codes.js';
import { type PageRequest, paginated } from '../../../core/http/pagination.js';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import { type Clock, InjectClock } from '../../../core/time/clock.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import type { AdminPrincipal } from '../../admin/admin-session.service.js';
import { type AuditActor, AuditService } from '../../audit-log/audit.service.js';
import { recomputeProductAggregates } from '../../catalog/product-aggregates.js';
import { cacheTags, isValidCacheTag } from '../../revalidation/cache-tags.js';
import { enqueueRevalidation } from '../../revalidation/revalidation-outbox.js';
import { RevalidationService } from '../../revalidation/revalidation.service.js';

export type ModerationAction = 'approve' | 'reject';

const note = z.string().trim().min(1).max(500).optional();
export const moderateSchema = z.strictObject({ version: z.number().int().positive(), note });
export const bulkSchema = z.strictObject({
  action: z.enum(['approve', 'reject']),
  note,
  items: z
    .array(z.strictObject({ id: z.uuid(), version: z.number().int().positive() }))
    .min(1)
    .max(50)
    .refine((items) => new Set(items.map((i) => i.id)).size === items.length, {
      message: 'Each review once',
    }),
});

export interface ReviewListFilters {
  status?: 'pending' | 'approved' | 'rejected';
  productId?: string;
  rating?: number;
  verified?: boolean;
}

const INCLUDE = {
  product: { select: { id: true, name: true, slug: true, status: true, deletedAt: true } },
  moderatedBy: { select: { id: true, name: true } },
} as const satisfies Prisma.ReviewInclude;
type Row = Prisma.ReviewGetPayload<{ include: typeof INCLUDE }>;

/**
 * Title and body are PLAIN TEXT exactly as the customer wrote them (never HTML, never
 * transformed here): the admin panel and the storefront render them as text.
 */
export interface AdminReviewView {
  id: string;
  product: { id: string; name: string; slug: string; live: boolean };
  authorName: string;
  rating: number;
  title: string | null;
  body: string;
  isVerifiedPurchase: boolean;
  status: string;
  moderationNote: string | null;
  moderatedBy: { id: string; name: string } | null;
  moderatedAt: string | null;
  version: number;
  createdAt: string;
}

export interface BulkItemResult {
  id: string;
  ok: boolean;
  status?: string;
  version?: number;
  error?: { code: string; message: string; currentVersion?: number };
}

const notFound = () => new AppException(404, ErrorCode.REVIEW_NOT_FOUND, 'Review not found.');
const versionConflict = (currentVersion: number) =>
  new AppException(
    409,
    ErrorCode.VERSION_CONFLICT,
    'This review changed since you loaded it. Reload and try again.',
    { currentVersion },
  );

/**
 * Review moderation (B5b-2). One review per transaction: product row lock (FOR NO KEY
 * UPDATE) → review row lock → version check → status → rating_* recomputed from APPROVED
 * reviews → revalidation row → audit, all committed together. Parallel moderation of one
 * product serializes on its row, so the aggregate is always exact. Reviews of archived or
 * deleted products can be moderated too (their aggregate is kept right; no product page tags
 * then). Bulk = the same per review, each its own transaction, one result per id (a wrong or
 * stale id never undoes the others).
 */
@Injectable()
export class AdminReviewsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly revalidation: RevalidationService,
    @InjectClock() private readonly clock: Clock,
  ) {}

  async list(filters: ReviewListFilters, page: PageRequest): Promise<Paginated<AdminReviewView>> {
    const where: Prisma.ReviewWhereInput = {
      ...(filters.status ? { status: filters.status } : {}),
      ...(filters.productId ? { productId: filters.productId } : {}),
      ...(filters.rating ? { rating: filters.rating } : {}),
      ...(filters.verified === undefined ? {} : { isVerifiedPurchase: filters.verified }),
    };
    const [rows, total] = await Promise.all([
      this.prisma.review.findMany({
        where,
        include: INCLUDE,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: page.offset,
        take: page.pageSize,
      }),
      this.prisma.review.count({ where }),
    ]);
    return paginated(rows.map(toView), total, page);
  }

  async get(id: string): Promise<AdminReviewView> {
    const row = await this.prisma.review.findUnique({ where: { id }, include: INCLUDE });
    if (!row) throw notFound();
    return toView(row);
  }

  async moderate(
    admin: AdminPrincipal,
    actor: AuditActor,
    id: string,
    action: ModerationAction,
    input: z.output<typeof moderateSchema>,
  ): Promise<AdminReviewView> {
    await this.one(admin, actor, id, action, input.version, input.note);
    await this.revalidation.kick();
    return this.get(id);
  }

  async bulk(admin: AdminPrincipal, actor: AuditActor, input: z.output<typeof bulkSchema>) {
    // Product order, then id: the same rows are always taken in the same order.
    const heads = await this.prisma.review.findMany({
      where: { id: { in: input.items.map((i) => i.id) } },
      select: { id: true, productId: true },
    });
    const productOf = new Map(heads.map((h) => [h.id, h.productId]));
    const items = [...input.items].sort((a, b) => {
      const pa = productOf.get(a.id) ?? '';
      const pb = productOf.get(b.id) ?? '';
      return pa === pb ? (a.id < b.id ? -1 : 1) : pa < pb ? -1 : 1;
    });
    const results: BulkItemResult[] = [];
    for (const item of items) {
      try {
        const row = await this.one(admin, actor, item.id, input.action, item.version, input.note);
        results.push({ id: item.id, ok: true, status: row.status, version: row.version });
      } catch (error) {
        if (!(error instanceof AppException)) throw error;
        const details = error.details as { currentVersion?: number } | undefined;
        results.push({
          id: item.id,
          ok: false,
          error: {
            code: error.code,
            message: error.message,
            ...(details?.currentVersion ? { currentVersion: details.currentVersion } : {}),
          },
        });
      }
    }
    await this.revalidation.kick();
    // Results in the order the ids were sent.
    const byId = new Map(results.map((r) => [r.id, r]));
    const ordered = input.items.map((i) => byId.get(i.id)!);
    return {
      results: ordered,
      succeeded: ordered.filter((r) => r.ok).length,
      failed: ordered.filter((r) => !r.ok).length,
    };
  }

  /** One review, one transaction. Moderating to the status it already has is a no-op. */
  private async one(
    admin: AdminPrincipal,
    actor: AuditActor,
    id: string,
    action: ModerationAction,
    version: number,
    moderationNote: string | undefined,
  ): Promise<{ status: string; version: number }> {
    const head = await this.prisma.review.findUnique({
      where: { id },
      select: { productId: true },
    });
    if (!head) throw notFound();
    return this.prisma.$transaction(async (tx) => {
      const [product] = await tx.$queryRaw<
        Array<{ slug: string; live: boolean }>
      >`SELECT slug, (status = 'active' AND deleted_at IS NULL) AS live
        FROM products WHERE id = ${head.productId}::uuid FOR NO KEY UPDATE`;
      const [locked] = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM reviews WHERE id = ${id}::uuid FOR UPDATE`;
      if (!locked || !product) throw notFound();
      const review = await tx.review.findUniqueOrThrow({ where: { id } });
      if (review.version !== version) throw versionConflict(review.version);
      const to = action === 'approve' ? 'approved' : 'rejected';
      if (review.status === to) return { status: review.status, version: review.version };
      const now = this.clock.now();
      const updated = await tx.review.update({
        where: { id },
        data: {
          status: to,
          moderatedById: admin.adminId,
          moderatedAt: now,
          moderationNote: moderationNote ?? null,
          updatedAt: now,
        },
      });
      // Only approved reviews count; a change from or to approved moves the aggregate.
      await recomputeProductAggregates(tx, [review.productId], { only: 'rating' });
      if (review.status === 'approved' || to === 'approved') {
        await enqueueRevalidation(tx, reviewTags(review.productId, product.slug, product.live));
      }
      await this.audit.record(tx, actor, {
        action: `review.${to}`,
        entityType: 'review',
        entityId: id,
        before: { status: review.status },
        after: { status: to, note: moderationNote ?? null, productId: review.productId },
      });
      return { status: updated.status, version: updated.version };
    });
  }
}

/** Approved reviews show on the product page and the rating in lists. */
function reviewTags(productId: string, slug: string, live: boolean): string[] {
  const tags = [cacheTags.reviews(productId)];
  if (live) tags.push(cacheTags.product(slug), cacheTags.products);
  return tags.filter((tag) => isValidCacheTag(tag));
}

function toView(row: Row): AdminReviewView {
  return {
    id: row.id,
    product: {
      id: row.product.id,
      name: row.product.name,
      slug: row.product.slug,
      live: row.product.status === 'active' && row.product.deletedAt === null,
    },
    authorName: row.authorName,
    rating: row.rating,
    title: row.title,
    body: row.body,
    isVerifiedPurchase: row.isVerifiedPurchase,
    status: row.status,
    moderationNote: row.moderationNote,
    moderatedBy: row.moderatedBy,
    moderatedAt: row.moderatedAt ? iso(row.moderatedAt) : null,
    version: row.version,
    createdAt: iso(row.createdAt),
  };
}
