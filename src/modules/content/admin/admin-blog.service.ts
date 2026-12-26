import { Injectable } from '@nestjs/common';
import { z } from 'zod';

import { imageAsset } from '../../../contract/mappers.js';
import type { ImageAsset, Paginated } from '../../../contract/types/index.js';
import { InjectEnv } from '../../../core/config/config.module.js';
import type { Env } from '../../../core/config/env.js';
import { AppException } from '../../../core/errors/app-exception.js';
import { ErrorCode } from '../../../core/errors/error-codes.js';
import { type PageRequest, paginated } from '../../../core/http/pagination.js';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import { type Clock, InjectClock } from '../../../core/time/clock.js';
import { Prisma } from '../../../generated/prisma/client.js';
import { type AuditActor, AuditService } from '../../audit-log/audit.service.js';
import { slugify, slugSchema, SlugsService, slugTaken } from '../../catalog/slugs.service.js';
import { MediaService, type StoredImage } from '../../media/media.service.js';
import { cacheTags, isValidCacheTag } from '../../revalidation/cache-tags.js';
import { enqueueRevalidation } from '../../revalidation/revalidation-outbox.js';
import { RevalidationService } from '../../revalidation/revalidation.service.js';
import {
  fieldError,
  imageInputSchema,
  iso,
  isUniqueViolation,
  notFound,
  plain,
  position,
  type Tx,
  versionConflict,
  versionSchema,
} from './content-admin.shared.js';
import { CONTENT_HTML_MAX, MediaUrlRule, sanitizeContentHtml } from './html-sanitizer.js';

/* ─── Schemas ─── */

export const contentHtmlSchema = z
  .string()
  .max(CONTENT_HTML_MAX, `The content must be at most ${CONTENT_HTML_MAX} characters`);

const categoryFields = {
  name: plain(80),
  slug: slugSchema,
  description: plain(300).nullable(),
  position,
};
export const createBlogCategorySchema = z.strictObject({
  ...categoryFields,
  slug: slugSchema.optional(),
  description: categoryFields.description.default(null),
  position: position.default(0),
});
export const updateBlogCategorySchema = z
  .strictObject(categoryFields)
  .partial()
  .extend({ version: versionSchema });

export const BLOG_POST_MAX_PRODUCTS = 12;

const postFields = {
  title: plain(200),
  slug: slugSchema,
  excerpt: plain(500),
  cover: imageInputSchema,
  categoryId: z.uuid(),
  authorName: plain(80),
  authorTitle: plain(80).nullable(),
  authorAvatar: imageInputSchema.nullable(),
  contentHtml: contentHtmlSchema,
  tags: z
    .array(plain(40))
    .max(20, 'At most 20 tags')
    .refine((tags) => new Set(tags).size === tags.length, 'Each tag once'),
  readingMinutes: z.int().min(1).max(240),
  productIds: z
    .array(z.uuid())
    .max(BLOG_POST_MAX_PRODUCTS, `At most ${BLOG_POST_MAX_PRODUCTS} products`)
    .refine((ids) => new Set(ids).size === ids.length, 'Each product once'),
  seoTitle: plain(70).nullable(),
  seoDescription: plain(160).nullable(),
};
export const createBlogPostSchema = z.strictObject({
  ...postFields,
  slug: slugSchema.optional(),
  authorTitle: postFields.authorTitle.default(null),
  authorAvatar: postFields.authorAvatar.default(null),
  tags: postFields.tags.default([]),
  readingMinutes: postFields.readingMinutes.optional(),
  productIds: postFields.productIds.default([]),
  seoTitle: postFields.seoTitle.default(null),
  seoDescription: postFields.seoDescription.default(null),
});
export const updateBlogPostSchema = z
  .strictObject(postFields)
  .partial()
  .extend({ version: versionSchema });

/* ─── Views ─── */

export interface AdminBlogCategoryView {
  id: string;
  slug: string;
  name: string;
  description: string | null;
  position: number;
  postCount: number;
  version: number;
  updatedAt: string;
}

export interface AdminBlogPostSummary {
  id: string;
  slug: string;
  title: string;
  status: 'draft' | 'published';
  category: { id: string; slug: string; name: string };
  publishedAt: string | null;
  version: number;
  updatedAt: string;
}

export interface AdminBlogPostView extends AdminBlogPostSummary {
  excerpt: string;
  cover: ImageAsset | null;
  authorName: string;
  authorTitle: string | null;
  authorAvatar: ImageAsset | null;
  /** Sanitized HTML as stored (what the shop gets). */
  contentHtml: string;
  tags: string[];
  readingMinutes: number;
  productIds: string[];
  seoTitle: string | null;
  seoDescription: string | null;
  createdAt: string;
}

/** Write responses: did the sanitizer change the HTML that was sent (removed or normalized)? */
export interface ContentWriteResult<T> {
  item: T;
  htmlAdjusted: boolean;
}

const postInclude = {
  category: { select: { id: true, slug: true, name: true } },
  products: { orderBy: [{ position: 'asc' }, { productId: 'asc' }], select: { productId: true } },
} as const satisfies Prisma.BlogPostInclude;
type PostRow = Prisma.BlogPostGetPayload<{ include: typeof postInclude }>;

const categoryInUse = (posts: number) =>
  new AppException(
    409,
    ErrorCode.BLOG_CATEGORY_IN_USE,
    'Posts (drafts included) still use this category. Move them first.',
    { posts },
  );

const emptyContent = () =>
  fieldError('contentHtml', 'Add some text or an image before publishing (nothing was left).');

/** ~200 words a minute, at least 1. */
function readingMinutes(html: string): number {
  const words = html
    .replace(/<[^>]*>/g, ' ')
    .split(/\s+/)
    .filter(Boolean).length;
  return Math.min(240, Math.max(1, Math.round(words / 200)));
}

/**
 * Blog posts and categories. Article HTML is sanitized ON WRITE (html-sanitizer.ts); images
 * inside it must be site paths or admin uploads (attached by URL, detached when removed — the
 * media sweep deletes them 7 days later if nothing uses them). Post slugs go through the slug
 * service (`slugs:blog_post`): a published post's old slug redirects. Every write: lock →
 * version → change → outbox (`blog`, `blog-post:<old/new slug>` when it is or was public) →
 * audit, one transaction.
 */
@Injectable()
export class AdminBlogService {
  private readonly mediaUrls: MediaUrlRule;

  constructor(
    private readonly prisma: PrismaService,
    private readonly slugs: SlugsService,
    private readonly media: MediaService,
    private readonly audit: AuditService,
    private readonly revalidation: RevalidationService,
    @InjectClock() private readonly clock: Clock,
    @InjectEnv() env: Env,
  ) {
    this.mediaUrls = new MediaUrlRule(env.STORAGE_PUBLIC_URL);
  }

  /* ─── Categories ─── */

  async listCategories(): Promise<AdminBlogCategoryView[]> {
    const rows = await this.prisma.blogCategory.findMany({
      where: { deletedAt: null },
      include: { _count: { select: { posts: { where: { deletedAt: null } } } } },
      orderBy: [{ position: 'asc' }, { slug: 'asc' }],
    });
    return rows.map((row) => ({
      id: row.id,
      slug: row.slug,
      name: row.name,
      description: row.description,
      position: row.position,
      postCount: row._count.posts,
      version: row.version,
      updatedAt: row.updatedAt.toISOString(),
    }));
  }

  private async getCategory(id: string): Promise<AdminBlogCategoryView> {
    const found = (await this.listCategories()).find((c) => c.id === id);
    if (!found) throw notFound('Blog category');
    return found;
  }

  async createCategory(actor: AuditActor, input: z.output<typeof createBlogCategorySchema>) {
    const slug = input.slug ?? slugify(input.name);
    if (!slug) throw fieldError('slug', 'Enter a slug (latin letters, digits and hyphens)');
    const id = await this.write(async (tx) => {
      const row = await tx.blogCategory.create({
        data: { slug, name: input.name, description: input.description, position: input.position },
      });
      await enqueueRevalidation(tx, [cacheTags.blog]);
      await this.audit.record(tx, actor, {
        action: 'blog_category.created',
        entityType: 'blog_category',
        entityId: row.id,
        after: { slug, name: row.name, description: row.description, position: row.position },
      });
      return row.id;
    });
    return this.getCategory(id);
  }

  async updateCategory(
    actor: AuditActor,
    id: string,
    input: z.output<typeof updateBlogCategorySchema>,
  ) {
    await this.write(async (tx) => {
      const current = await this.lockCategory(tx, id);
      if (current.version !== input.version) throw versionConflict(current.version);
      const updated = await tx.blogCategory.update({
        where: { id },
        data: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.slug !== undefined ? { slug: input.slug } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.position !== undefined ? { position: input.position } : {}),
        },
      });
      // Post pages show their category (name, slug): every published post of it.
      const posts = await tx.blogPost.findMany({
        where: { categoryId: id, status: 'published', deletedAt: null },
        select: { slug: true },
      });
      await enqueueRevalidation(
        tx,
        [cacheTags.blog, ...posts.map((p) => cacheTags.blogPost(p.slug))].filter((tag) =>
          isValidCacheTag(tag),
        ),
      );
      await this.audit.record(tx, actor, {
        action: 'blog_category.updated',
        entityType: 'blog_category',
        entityId: id,
        before: categoryAudit(current),
        after: categoryAudit(updated),
      });
    });
    return this.getCategory(id);
  }

  /** Soft delete; refused while any post (drafts included) uses it. The slug stays taken. */
  async removeCategory(actor: AuditActor, id: string, version: number): Promise<void> {
    await this.write(async (tx) => {
      const current = await this.lockCategory(tx, id);
      if (current.version !== version) throw versionConflict(current.version);
      const posts = await tx.blogPost.count({ where: { categoryId: id, deletedAt: null } });
      if (posts) throw categoryInUse(posts);
      await tx.blogCategory.update({ where: { id }, data: { deletedAt: this.clock.now() } });
      await enqueueRevalidation(tx, [cacheTags.blog]);
      await this.audit.record(tx, actor, {
        action: 'blog_category.deleted',
        entityType: 'blog_category',
        entityId: id,
        before: categoryAudit(current),
      });
    });
  }

  /* ─── Posts ─── */

  async listPosts(
    filters: { status?: 'draft' | 'published'; categoryId?: string; q?: string },
    page: PageRequest,
  ): Promise<Paginated<AdminBlogPostSummary>> {
    const where: Prisma.BlogPostWhereInput = {
      deletedAt: null,
      ...(filters.status ? { status: filters.status } : {}),
      ...(filters.categoryId ? { categoryId: filters.categoryId } : {}),
      ...(filters.q
        ? {
            OR: [
              { title: { contains: filters.q, mode: 'insensitive' } },
              { slug: { contains: filters.q.toLowerCase() } },
            ],
          }
        : {}),
    };
    const [total, rows] = await Promise.all([
      this.prisma.blogPost.count({ where }),
      this.prisma.blogPost.findMany({
        where,
        include: postInclude,
        orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
        skip: page.offset,
        take: page.pageSize,
      }),
    ]);
    return paginated(rows.map(postSummary), total, page);
  }

  async getPost(id: string): Promise<AdminBlogPostView> {
    const row = await this.prisma.blogPost.findFirst({
      where: { id, deletedAt: null },
      include: postInclude,
    });
    if (!row) throw notFound('Post');
    return postView(row);
  }

  /** Always created as a draft; publish is its own step. */
  async createPost(
    actor: AuditActor,
    input: z.output<typeof createBlogPostSchema>,
  ): Promise<ContentWriteResult<AdminBlogPostView>> {
    const html = this.sanitize(input.contentHtml);
    const id = await this.write(async (tx) => {
      await this.slugs.lock(tx, 'blog_post');
      const slug = input.slug ?? slugify(input.title);
      if (!slug) throw fieldError('slug', 'Enter a slug (latin letters, digits and hyphens)');
      if (await tx.blogPost.findUnique({ where: { slug }, select: { id: true } })) {
        throw slugTaken(slug);
      }
      await this.slugs.claim(tx, 'blog_post', [slug], []);
      await this.assertCategory(tx, input.categoryId);
      await this.assertProducts(tx, input.productIds);
      await this.attachBodyImages(tx, html.storageImages);
      const cover = await this.media.attach(tx, input.cover, ['blog']);
      const avatar = input.authorAvatar
        ? await this.media.attach(tx, input.authorAvatar, ['blog'])
        : null;
      const row = await tx.blogPost.create({
        data: {
          slug,
          title: input.title,
          excerpt: input.excerpt,
          cover,
          categoryId: input.categoryId,
          authorName: input.authorName,
          authorTitle: input.authorTitle,
          authorAvatar: avatar ?? Prisma.DbNull,
          contentHtml: html.html,
          tags: input.tags,
          readingMinutes: input.readingMinutes ?? readingMinutes(html.html),
          seoTitle: input.seoTitle,
          seoDescription: input.seoDescription,
          status: 'draft',
        },
      });
      await this.setProducts(tx, row.id, input.productIds);
      await this.audit.record(tx, actor, {
        action: 'blog_post.created',
        entityType: 'blog_post',
        entityId: row.id,
        after: postAudit(row, input.productIds),
      });
      return row.id;
    });
    return { item: await this.getPost(id), htmlAdjusted: html.changed };
  }

  async updatePost(
    actor: AuditActor,
    id: string,
    input: z.output<typeof updateBlogPostSchema>,
  ): Promise<ContentWriteResult<AdminBlogPostView>> {
    const html = input.contentHtml !== undefined ? this.sanitize(input.contentHtml) : null;
    await this.write(async (tx) => {
      await this.slugs.lock(tx, 'blog_post');
      const current = await this.lockPost(tx, id);
      if (current.version !== input.version) throw versionConflict(current.version);
      const published = current.status === 'published';
      if (html && published && html.empty) throw emptyContent();

      const slug = input.slug ?? current.slug;
      if (slug !== current.slug) {
        const other = await tx.blogPost.findUnique({ where: { slug }, select: { id: true } });
        if (other && other.id !== id) throw slugTaken(slug);
        // A post that was never published had no public URL: no redirect.
        await this.slugs.changeSlug(tx, 'blog_post', {
          id,
          oldSlug: current.slug,
          newSlug: slug,
          wasPublic: current.publishedAt !== null,
        });
      }
      if (input.categoryId && input.categoryId !== current.categoryId) {
        await this.assertCategory(tx, input.categoryId);
      }
      const productIdsBefore = (
        await tx.blogPostProduct.findMany({
          where: { postId: id },
          orderBy: [{ position: 'asc' }, { productId: 'asc' }],
          select: { productId: true },
        })
      ).map((p) => p.productId);
      if (input.productIds) {
        await this.assertProducts(
          tx,
          input.productIds.filter((pid) => !productIdsBefore.includes(pid)),
        );
        await this.setProducts(tx, id, input.productIds);
      }
      if (html) {
        await this.attachBodyImages(tx, html.storageImages);
        const before = sanitizeContentHtml(current.contentHtml, this.mediaUrls).storageImages;
        await this.media.detachUrls(
          tx,
          before.filter((url) => !html.storageImages.includes(url)),
        );
      }
      let cover: StoredImage | undefined;
      if (input.cover) {
        cover = await this.media.attach(tx, input.cover, ['blog']);
        await this.media.detach(tx, current.cover, [cover.mediaId]);
      }
      let avatar: StoredImage | null | undefined;
      if (input.authorAvatar !== undefined) {
        avatar = input.authorAvatar
          ? await this.media.attach(tx, input.authorAvatar, ['blog'])
          : null;
        await this.media.detach(tx, current.authorAvatar, avatar ? [avatar.mediaId] : []);
      }
      const updated = await tx.blogPost.update({
        where: { id },
        data: {
          slug,
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.excerpt !== undefined ? { excerpt: input.excerpt } : {}),
          ...(cover ? { cover } : {}),
          ...(input.categoryId !== undefined ? { categoryId: input.categoryId } : {}),
          ...(input.authorName !== undefined ? { authorName: input.authorName } : {}),
          ...(input.authorTitle !== undefined ? { authorTitle: input.authorTitle } : {}),
          ...(avatar !== undefined ? { authorAvatar: avatar ?? Prisma.DbNull } : {}),
          ...(html
            ? {
                contentHtml: html.html,
                ...(input.readingMinutes === undefined
                  ? { readingMinutes: readingMinutes(html.html) }
                  : {}),
              }
            : {}),
          ...(input.readingMinutes !== undefined ? { readingMinutes: input.readingMinutes } : {}),
          ...(input.tags !== undefined ? { tags: input.tags } : {}),
          ...(input.seoTitle !== undefined ? { seoTitle: input.seoTitle } : {}),
          ...(input.seoDescription !== undefined ? { seoDescription: input.seoDescription } : {}),
          // A products-only change still bumps the version (the trigger needs an UPDATE).
          updatedAt: this.clock.now(),
        },
      });
      if (published) await enqueueRevalidation(tx, postTags(current.slug, slug));
      await this.audit.record(tx, actor, {
        action: 'blog_post.updated',
        entityType: 'blog_post',
        entityId: id,
        before: postAudit(current, productIdsBefore),
        after: postAudit(updated, input.productIds ?? productIdsBefore),
      });
    });
    return { item: await this.getPost(id), htmlAdjusted: html?.changed ?? false };
  }

  /** draft → published (published_at = first publish); refused when nothing would show. */
  async publishPost(actor: AuditActor, id: string, version: number): Promise<AdminBlogPostView> {
    await this.write(async (tx) => {
      const current = await this.lockPost(tx, id);
      if (current.version !== version) throw versionConflict(current.version);
      if (current.status === 'published') return;
      if (sanitizeContentHtml(current.contentHtml, this.mediaUrls).empty) throw emptyContent();
      await this.assertCategory(tx, current.categoryId);
      const updated = await tx.blogPost.update({
        where: { id },
        data: { status: 'published', publishedAt: current.publishedAt ?? this.clock.now() },
      });
      await enqueueRevalidation(tx, postTags(current.slug, current.slug));
      await this.audit.record(tx, actor, {
        action: 'blog_post.published',
        entityType: 'blog_post',
        entityId: id,
        before: { status: current.status, publishedAt: current.publishedAt },
        after: { status: updated.status, publishedAt: updated.publishedAt },
      });
    });
    return this.getPost(id);
  }

  async unpublishPost(actor: AuditActor, id: string, version: number): Promise<AdminBlogPostView> {
    await this.write(async (tx) => {
      const current = await this.lockPost(tx, id);
      if (current.version !== version) throw versionConflict(current.version);
      if (current.status === 'draft') return;
      await tx.blogPost.update({ where: { id }, data: { status: 'draft' } });
      await enqueueRevalidation(tx, postTags(current.slug, current.slug));
      await this.audit.record(tx, actor, {
        action: 'blog_post.unpublished',
        entityType: 'blog_post',
        entityId: id,
        before: { status: current.status },
        after: { status: 'draft' },
      });
    });
    return this.getPost(id);
  }

  /** Soft delete: the slug stays taken; its images start their grace period. */
  async removePost(actor: AuditActor, id: string, version: number): Promise<void> {
    await this.write(async (tx) => {
      const current = await this.lockPost(tx, id);
      if (current.version !== version) throw versionConflict(current.version);
      await tx.blogPost.update({ where: { id }, data: { deletedAt: this.clock.now() } });
      await this.media.detach(tx, current.cover);
      await this.media.detach(tx, current.authorAvatar);
      await this.media.detachUrls(
        tx,
        sanitizeContentHtml(current.contentHtml, this.mediaUrls).storageImages,
      );
      if (current.status === 'published') {
        await enqueueRevalidation(tx, postTags(current.slug, current.slug));
      }
      await this.audit.record(tx, actor, {
        action: 'blog_post.deleted',
        entityType: 'blog_post',
        entityId: id,
        before: { slug: current.slug, title: current.title, status: current.status },
      });
    });
  }

  /* ─── Helpers ─── */

  /** Sanitizes; any image that is not a site path or a bucket URL → 422 (never dropped silently). */
  sanitize(input: string) {
    const result = sanitizeContentHtml(input, this.mediaUrls);
    if (result.rejectedImages.length) {
      throw fieldError(
        'contentHtml',
        'Images must be uploaded to the store first (or be a site path starting with "/"): ' +
          result.rejectedImages.slice(0, 3).join(', '),
      );
    }
    return result;
  }

  private async attachBodyImages(tx: Tx, urls: string[]): Promise<void> {
    const missing = await this.media.attachUrls(tx, urls);
    if (missing.length) {
      throw fieldError(
        'contentHtml',
        `These images are not uploads of this store: ${missing.slice(0, 3).join(', ')}`,
      );
    }
  }

  private async lockCategory(tx: Tx, id: string) {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM blog_categories WHERE id = ${id}::uuid AND deleted_at IS NULL FOR UPDATE`;
    if (!locked.length) throw notFound('Blog category');
    return tx.blogCategory.findUniqueOrThrow({ where: { id } });
  }

  private async lockPost(tx: Tx, id: string) {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM blog_posts WHERE id = ${id}::uuid AND deleted_at IS NULL FOR UPDATE`;
    if (!locked.length) throw notFound('Post');
    return tx.blogPost.findUniqueOrThrow({ where: { id } });
  }

  /** The category exists and is not deleted; KEY SHARE lock keeps it from being deleted now. */
  private async assertCategory(tx: Tx, id: string): Promise<void> {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM blog_categories WHERE id = ${id}::uuid AND deleted_at IS NULL FOR KEY SHARE`;
    if (!rows.length) throw fieldError('categoryId', 'Choose an existing blog category');
  }

  private async assertProducts(tx: Tx, ids: string[]): Promise<void> {
    if (!ids.length) return;
    const found = await tx.product.findMany({
      where: { id: { in: ids }, deletedAt: null },
      select: { id: true },
    });
    const ok = new Set(found.map((p) => p.id));
    const bad = ids.filter((pid) => !ok.has(pid));
    if (bad.length) throw fieldError('productIds', `Unknown products: ${bad.join(', ')}`);
  }

  private async setProducts(tx: Tx, postId: string, ids: string[]): Promise<void> {
    await tx.blogPostProduct.deleteMany({ where: { postId } });
    if (ids.length) {
      await tx.blogPostProduct.createMany({
        data: ids.map((productId, index) => ({ postId, productId, position: index })),
      });
    }
  }

  private async write<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    let result: T;
    try {
      result = await this.prisma.$transaction(fn, { timeout: 30_000 });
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

function postTags(oldSlug: string, newSlug: string): string[] {
  return [cacheTags.blog, cacheTags.blogPost(oldSlug), cacheTags.blogPost(newSlug)].filter((tag) =>
    isValidCacheTag(tag),
  );
}

function postSummary(row: PostRow): AdminBlogPostSummary {
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    status: row.status,
    category: row.category,
    publishedAt: iso(row.publishedAt),
    version: row.version,
    updatedAt: row.updatedAt.toISOString(),
  };
}

function postView(row: PostRow): AdminBlogPostView {
  return {
    ...postSummary(row),
    excerpt: row.excerpt,
    cover: imageAsset(row.cover),
    authorName: row.authorName,
    authorTitle: row.authorTitle,
    authorAvatar: imageAsset(row.authorAvatar),
    contentHtml: row.contentHtml,
    tags: row.tags,
    readingMinutes: row.readingMinutes,
    productIds: row.products.map((p) => p.productId),
    seoTitle: row.seoTitle,
    seoDescription: row.seoDescription,
    createdAt: row.createdAt.toISOString(),
  };
}

function categoryAudit(row: {
  slug: string;
  name: string;
  description: string | null;
  position: number;
  version: number;
}): Record<string, unknown> {
  return {
    slug: row.slug,
    name: row.name,
    description: row.description,
    position: row.position,
    version: row.version,
  };
}

/** HTML itself is not copied into the audit (size); its length and image URLs are. */
function postAudit(
  row: {
    slug: string;
    title: string;
    excerpt: string;
    status: string;
    categoryId: string;
    contentHtml: string;
    cover: unknown;
    tags: string[];
    version: number;
  },
  productIds: string[],
): Record<string, unknown> {
  return {
    slug: row.slug,
    title: row.title,
    excerpt: row.excerpt,
    status: row.status,
    categoryId: row.categoryId,
    cover: imageAsset(row.cover)?.url ?? null,
    contentLength: row.contentHtml.length,
    contentHash: hash(row.contentHtml),
    tags: row.tags,
    productIds,
    version: row.version,
  };
}

/** Short stable fingerprint (FNV-1a) so the audit shows WHETHER the body changed. */
function hash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}
