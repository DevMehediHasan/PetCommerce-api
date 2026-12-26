import { Injectable } from '@nestjs/common';

import { imageAsset, iso, optional, seoMeta } from '../../contract/mappers.js';
import type {
  Banner,
  BannerPlacement,
  BlogCategory,
  BlogPost,
  BlogPostSummary,
  FlashSaleDetail,
  ImageAsset,
  Paginated,
  SeoMeta,
} from '../../contract/types/index.js';
import { AppException } from '../../core/errors/app-exception.js';
import { ErrorCode } from '../../core/errors/error-codes.js';
import { pageRequest, paginated } from '../../core/http/pagination.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { type Clock, InjectClock } from '../../core/time/clock.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { ProductsService } from '../catalog/products.service.js';
import { TaxonomyService } from '../catalog/taxonomy.js';

export const BLOG_PAGE_SIZE = 9;
export const BLOG_MAX_PAGE_SIZE = 60;
export const RELATED_POSTS_MAX = 12;

/** GET /pages/:slug */
export interface PublicPage {
  slug: string;
  title: string;
  contentHtml: string;
  seo: SeoMeta | null;
  updatedAt: string;
}

/** GET /faqs — groups in order of their first question. */
export interface FaqGroup {
  id: string;
  title: string;
  items: Array<{ id: string; question: string; answer: string }>;
}

const notFound = (what: string) => new AppException(404, ErrorCode.NOT_FOUND, `${what} not found`);

const slugify = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '') || 'faq';

/** Banners, flash sale, blog, static pages and FAQ — published/scheduled content only. */
@Injectable()
export class ContentService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly products: ProductsService,
    private readonly taxonomy: TaxonomyService,
    @InjectClock() private readonly clock: Clock,
  ) {}

  /* ─── Merchandising ─── */

  /** Active banners whose schedule includes now (null start/end = open). */
  async banners(placement: BannerPlacement): Promise<Banner[]> {
    const now = this.clock.now();
    const rows = await this.prisma.banner.findMany({
      where: {
        placement,
        isActive: true,
        deletedAt: null,
        AND: [
          { OR: [{ startsAt: null }, { startsAt: { lte: now } }] },
          { OR: [{ endsAt: null }, { endsAt: { gt: now } }] },
        ],
      },
      orderBy: [{ position: 'asc' }, { id: 'asc' }],
    });
    return rows.map((b) => ({
      id: b.id,
      title: b.title,
      ...optional('subtitle', b.subtitle),
      image: imageAsset(b.image) ?? { url: '', alt: '', width: 0, height: 0 },
      ...optional('mobileImage', imageAsset(b.mobileImage)),
      href: b.href,
      ...optional('ctaLabel', b.ctaLabel),
      placement: b.placement,
      position: b.position,
      startsAt: b.startsAt ? iso(b.startsAt) : null,
      endsAt: b.endsAt ? iso(b.endsAt) : null,
      isActive: b.isActive,
    }));
  }

  /** The running flash sale (latest start wins), or null. Products: live ones, sale order. */
  async activeFlashSale(): Promise<FlashSaleDetail | null> {
    const now = this.clock.now();
    const sale = await this.prisma.flashSale.findFirst({
      where: { isActive: true, deletedAt: null, startsAt: { lte: now }, endsAt: { gt: now } },
      orderBy: [{ startsAt: 'desc' }, { id: 'asc' }],
      include: { products: { orderBy: [{ position: 'asc' }, { productId: 'asc' }] } },
    });
    if (!sale) return null;
    const taxonomy = await this.taxonomy.load();
    const productIds = sale.products.map((p) => p.productId);
    const live = await this.prisma.product.findMany({
      where: {
        id: { in: productIds },
        status: 'active',
        deletedAt: null,
        categoryId: { in: taxonomy.visibleIds },
      },
      select: { id: true },
    });
    const liveIds = new Set(live.map((p) => p.id));
    return {
      id: sale.id,
      title: sale.title,
      startsAt: iso(sale.startsAt),
      endsAt: iso(sale.endsAt),
      productIds,
      products: await this.products.listItems(productIds.filter((id) => liveIds.has(id))),
    };
  }

  /* ─── Blog ─── */

  async blogCategories(): Promise<BlogCategory[]> {
    const rows = await this.prisma.blogCategory.findMany({
      where: { deletedAt: null },
      orderBy: [{ position: 'asc' }, { slug: 'asc' }],
    });
    return rows.map((c) => ({ id: c.id, slug: c.slug, name: c.name, description: c.description }));
  }

  private publishedPosts(): Prisma.BlogPostWhereInput {
    return { status: 'published', deletedAt: null, publishedAt: { lte: this.clock.now() } };
  }

  async blogPosts(query: {
    category?: string;
    page?: number;
    pageSize?: number;
  }): Promise<Paginated<BlogPostSummary>> {
    const page = pageRequest(query.page, query.pageSize, {
      pageSize: BLOG_PAGE_SIZE,
      maxPageSize: BLOG_MAX_PAGE_SIZE,
    });
    const where: Prisma.BlogPostWhereInput = {
      ...this.publishedPosts(),
      ...(query.category ? { category: { slug: query.category } } : {}),
    };
    const [total, rows] = await Promise.all([
      this.prisma.blogPost.count({ where }),
      this.prisma.blogPost.findMany({
        where,
        include: { category: true },
        orderBy: [{ publishedAt: 'desc' }, { id: 'asc' }],
        skip: page.offset,
        take: page.pageSize,
      }),
    ]);
    return paginated(rows.map(toPostSummary), total, page);
  }

  async blogPost(slug: string): Promise<BlogPost> {
    const post = await this.prisma.blogPost.findFirst({
      where: { slug, ...this.publishedPosts() },
      include: {
        category: true,
        products: { orderBy: [{ position: 'asc' }, { productId: 'asc' }] },
      },
    });
    if (!post) throw notFound('Post');
    return {
      ...toPostSummary(post),
      author: {
        name: post.authorName,
        title: post.authorTitle,
        avatar: imageAsset(post.authorAvatar),
      },
      updatedAt: iso(post.updatedAt),
      contentHtml: post.contentHtml,
      tags: post.tags,
      productIds: post.products.map((p) => p.productId),
      seo: seoMeta(post.seoTitle, post.seoDescription),
    };
  }

  /** Same category first, then the rest; newest first; 1–12 posts. */
  async relatedPosts(slug: string, limit: number): Promise<BlogPostSummary[]> {
    const post = await this.prisma.blogPost.findFirst({
      where: { slug, ...this.publishedPosts() },
      select: { id: true, categoryId: true },
    });
    if (!post) throw notFound('Post');
    const take = Math.min(Math.max(1, limit), RELATED_POSTS_MAX);
    const others = { ...this.publishedPosts(), id: { not: post.id } };
    const orderBy = [{ publishedAt: 'desc' as const }, { id: 'asc' as const }];
    const same = await this.prisma.blogPost.findMany({
      where: { ...others, categoryId: post.categoryId },
      include: { category: true },
      orderBy,
      take,
    });
    const rest =
      same.length < take
        ? await this.prisma.blogPost.findMany({
            where: { ...others, categoryId: { not: post.categoryId } },
            include: { category: true },
            orderBy,
            take: take - same.length,
          })
        : [];
    return [...same, ...rest].map(toPostSummary);
  }

  /* ─── Pages & FAQ ─── */

  async page(slug: string): Promise<PublicPage> {
    const page = await this.prisma.page.findFirst({
      where: {
        slug,
        status: 'published',
        deletedAt: null,
        OR: [{ publishedAt: null }, { publishedAt: { lte: this.clock.now() } }],
      },
    });
    if (!page) throw notFound('Page');
    return {
      slug: page.slug,
      title: page.title,
      contentHtml: page.contentHtml,
      seo: seoMeta(page.seoTitle, page.seoDescription),
      updatedAt: iso(page.updatedAt),
    };
  }

  async faqs(): Promise<FaqGroup[]> {
    const rows = await this.prisma.faq.findMany({
      where: { isActive: true, deletedAt: null },
      orderBy: [{ position: 'asc' }, { id: 'asc' }],
    });
    const groups = new Map<string, FaqGroup>();
    for (const row of rows) {
      let group = groups.get(row.group);
      if (!group) {
        group = { id: slugify(row.group), title: row.group, items: [] };
        groups.set(row.group, group);
      }
      group.items.push({ id: row.id, question: row.question, answer: row.answer });
    }
    return [...groups.values()];
  }
}

type PostRow = Prisma.BlogPostGetPayload<{ include: { category: true } }>;

function toPostSummary(post: PostRow): BlogPostSummary {
  return {
    id: post.id,
    slug: post.slug,
    title: post.title,
    excerpt: post.excerpt,
    cover:
      imageAsset(post.cover) ?? ({ url: '', alt: '', width: 0, height: 0 } satisfies ImageAsset),
    category: { id: post.category.id, slug: post.category.slug, name: post.category.name },
    // Published posts always have a date (the query requires publishedAt <= now).
    publishedAt: iso(post.publishedAt!),
    readingMinutes: post.readingMinutes,
  };
}
