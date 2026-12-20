// Copied from the frontend repo (src/types/blog.ts) so the seed reproduces the mock shop exactly.
// Keep in sync by hand when the frontend mocks change. Seed data only — never imported by src/.

import type { ID, ImageAsset, ISODateString, SeoMeta } from './common.js';

/** Blog categories are data (CMS/backend), like product categories. */
export interface BlogCategory {
  id: ID;
  slug: string;
  name: string;
  description: string | null;
}

export interface BlogAuthor {
  name: string;
  /** Short line under the name, e.g. "Veterinarian, Dhaka". */
  title: string | null;
  avatar: ImageAsset | null;
}

/** Row of GET /blog/posts. */
export interface BlogPostSummary {
  id: ID;
  slug: string;
  title: string;
  excerpt: string;
  /** 1200x630 — also used as the og:image. */
  cover: ImageAsset;
  category: Pick<BlogCategory, 'id' | 'slug' | 'name'>;
  publishedAt: ISODateString;
  /** Computed by the backend from the word count. */
  readingMinutes: number;
}

/** GET /blog/posts/:slug */
export interface BlogPost extends BlogPostSummary {
  author: BlogAuthor;
  updatedAt: ISODateString;
  /**
   * Article body as HTML from the CMS. UNTRUSTED: always sanitized with the blog allow-list
   * (src/lib/content/sanitize.ts) before rendering.
   */
  contentHtml: string;
  tags: string[];
  /** Products mentioned in the article ("shoppable" post), shown as product cards. */
  productIds: ID[];
  seo: SeoMeta | null;
}

/** GET /blog/posts query. */
export interface BlogPostQuery {
  /** Category slug. */
  category?: string;
  page?: number;
  pageSize?: number;
}
