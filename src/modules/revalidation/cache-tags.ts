/**
 * Next.js cache tags. A CONTRACT with the frontend (E:\PERSONAL\Ecom src/lib/api/cache-tags.ts):
 * when catalog/content data changes, the revalidation queue (B5a) sends these tags to the
 * frontend's POST /api/revalidate. Keep the names identical to the frontend's list.
 */
export const cacheTags = {
  /** Every product list, listing page, facet and search result. */
  products: 'products',
  /** One product detail page. */
  product: (slug: string) => `product:${slug}`,
  /** Category tree, navigation and every category page. */
  categories: 'categories',
  /** One category page, by path ("dog/dog-food"). */
  category: (path: string) => `category:${path}`,
  brands: 'brands',
  /** Banners, flash sale and other merchandising content. */
  content: 'content',
  /** Blog post lists, categories and the home teaser. */
  blog: 'blog',
  /** One blog post. */
  blogPost: (slug: string) => `blog-post:${slug}`,
  /** Approved reviews of one product. */
  reviews: (productId: string) => `reviews:${productId}`,
} as const;

/** Next.js limits tags to 256 characters. Allowed: "name" or "name:value". */
const CACHE_TAG_REGEX = /^[a-z][a-z-]*(?::[A-Za-z0-9/_.-]{1,200})?$/;

export function isValidCacheTag(tag: string): boolean {
  return tag.length <= 256 && CACHE_TAG_REGEX.test(tag);
}
