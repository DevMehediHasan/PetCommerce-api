// REFERENCE COPY of the frontend mock backend (E:\\PERSONAL\\Ecom, src/lib/api/mock/blog.ts), used only by the
// contract tests: the API must answer like this. Imports rewritten; logic unchanged.
// Re-copy when the frontend file changes.
/* eslint-disable */
// @ts-nocheck
import { blogCategories, blogPosts } from "./mocks.js";
import type { BlogPost, BlogPostQuery, BlogPostSummary } from "../../../src/contract/types/index.js";

import { notFound } from "./support.js";
import { paginate } from "./catalog.js";

/* Mock blog endpoints (the CMS / backend later). Newest first; only published posts. */

const BLOG_PAGE_SIZE = 9;

function toSummary(post: BlogPost): BlogPostSummary {
  const { id, slug, title, excerpt, cover, category, publishedAt, readingMinutes } = post;
  return { id, slug, title, excerpt, cover, category, publishedAt, readingMinutes };
}

const newestFirst = () => [...blogPosts].sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));

export const listBlogCategories = () => blogCategories;

export function listBlogPosts(query: BlogPostQuery) {
  const posts = newestFirst().filter(
    (post) => !query.category || post.category.slug === query.category,
  );
  return paginate(posts.map(toSummary), query.page, query.pageSize ?? BLOG_PAGE_SIZE);
}

export function getBlogPost(slug: string): BlogPost {
  const post = blogPosts.find((p) => p.slug === slug);
  if (!post) throw notFound("Post");
  return structuredClone(post);
}

export function getRelatedBlogPosts(slug: string, limit: number) {
  const post = getBlogPost(slug);
  const others = newestFirst().filter((p) => p.slug !== slug);
  const sameCategory = others.filter((p) => p.category.id === post.category.id);
  const rest = others.filter((p) => p.category.id !== post.category.id);
  return [...sameCategory, ...rest].slice(0, Math.min(Math.max(1, limit), 12)).map(toSummary);
}
