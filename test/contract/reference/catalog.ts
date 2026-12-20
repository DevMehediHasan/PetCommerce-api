// REFERENCE COPY of the frontend mock backend (E:\\PERSONAL\\Ecom, src/lib/api/mock/catalog.ts), used only by the
// contract tests: the API must answer like this. Imports rewritten; logic unchanged.
// Re-copy when the frontend file changes.
/* eslint-disable */
// @ts-nocheck
/**
 * Mock catalog "backend": filtering, sorting, pagination and facets live here (the API layer),
 * never in components — the real NestJS API will do the same work server-side.
 */
import { attributes, brands, categories, MOCK_ANCHOR, products, reviews } from "./mocks.js";
import { discountPercent } from "./support.js";
import type {
  Attribute,
  AttributeFacet,
  Brand,
  BrandSummary,
  Category,
  CategoryAttribute,
  CategoryBreadcrumb,
  CategoryDetail,
  CategoryNode,
  FacetOption,
  ID,
  Paginated,
  Product,
  ProductDetail,
  ProductFacets,
  ProductListItem,
  ProductQuery,
  ProductSpecification,
  Review,
  ReviewQuery,
  ReviewSummary,
  SearchSuggestions,
} from "../../../src/contract/types/index.js";

import { notFound } from "./support.js";

export const DEFAULT_PAGE_SIZE = 24;
export const MAX_PAGE_SIZE = 60;

/* ─── Lookups ─────────────────────────────────────────────────────────────── */

const activeCategories = categories.filter((c) => c.isActive);
const categoryById = new Map(activeCategories.map((c) => [c.id, c]));
const categoryBySlug = new Map(activeCategories.map((c) => [c.slug, c]));
const brandById = new Map(brands.map((b) => [b.id, b]));
const attributeById = new Map(attributes.map((a) => [a.id, a]));
const attributeByCode = new Map(attributes.map((a) => [a.code, a]));
const activeProducts = products.filter((p) => p.status === "active");

function ancestorsOf(category: Category): Category[] {
  const chain: Category[] = [];
  let current: Category | undefined = category;
  while (current) {
    chain.unshift(current);
    current = current.parentId ? categoryById.get(current.parentId) : undefined;
  }
  return chain; // root … category
}

function descendantIds(categoryId: ID): Set<ID> {
  const ids = new Set<ID>([categoryId]);
  let added = true;
  while (added) {
    added = false;
    for (const c of activeCategories) {
      if (c.parentId && ids.has(c.parentId) && !ids.has(c.id)) {
        ids.add(c.id);
        added = true;
      }
    }
  }
  return ids;
}

function breadcrumbsOf(category: Category): CategoryBreadcrumb[] {
  const chain = ancestorsOf(category);
  return chain.map((c, i) => ({
    id: c.id,
    slug: c.slug,
    name: c.name,
    path: chain
      .slice(0, i + 1)
      .map((x) => x.slug)
      .join("/"),
  }));
}

function breadcrumbOf(category: Category): CategoryBreadcrumb {
  return breadcrumbsOf(category).at(-1)!;
}

/** Own + inherited attribute config; a descendant's setting overrides its ancestor's. */
function effectiveAttributesOf(
  category: Category,
): Array<CategoryAttribute & { attribute: Attribute }> {
  const merged = new Map<ID, CategoryAttribute>();
  for (const c of ancestorsOf(category)) {
    for (const ca of c.attributes) merged.set(ca.attributeId, ca);
  }
  return [...merged.values()]
    .map((ca, i) => ({ ...ca, position: i, attribute: attributeById.get(ca.attributeId)! }))
    .filter((ca) => ca.attribute);
}

function brandSummary(brandId: ID | null): BrandSummary | null {
  const brand = brandId ? brandById.get(brandId) : undefined;
  return brand ? { id: brand.id, slug: brand.slug, name: brand.name } : null;
}

/* ─── Product helpers ─────────────────────────────────────────────────────── */

/** Listing price = cheapest in-stock variant, or cheapest overall when sold out. */
function listingVariant(product: Product) {
  const sorted = [...product.variants].sort((a, b) => a.price - b.price);
  return sorted.find((v) => v.stock > 0) ?? sorted[0];
}

function isInStock(product: Product): boolean {
  return product.variants.some((v) => v.stock > 0);
}

/** Products created within this many days of the mock "now" get the "New" badge. */
const NEW_PRODUCT_DAYS = 30;

export function toListItem(product: Product): ProductListItem {
  const variant = listingVariant(product);
  const purchasable =
    product.variants.find((v) => v.isDefault && v.stock > 0) ??
    product.variants.find((v) => v.stock > 0);
  const price = variant?.price ?? 0;
  const compareAtPrice = variant?.compareAtPrice ?? null;
  return {
    id: product.id,
    slug: product.slug,
    name: product.name,
    image: product.images[0] ?? null,
    secondaryImage: product.images[1] ?? null,
    brand: brandSummary(product.brandId),
    price,
    compareAtPrice,
    discountPercent: discountPercent(price, compareAtPrice),
    ratingAverage: product.ratingAverage,
    ratingCount: product.ratingCount,
    inStock: isInStock(product),
    isNew: MOCK_ANCHOR - Date.parse(product.createdAt) <= NEW_PRODUCT_DAYS * 86_400_000,
    defaultVariantId: purchasable?.id ?? null,
    variantCount: product.variants.length,
  };
}

/** Option values (e.g. "adult") a product has for an attribute, from specs and variants. */
function productOptionValues(product: Product, attribute: Attribute): Set<string> {
  const optionIds = new Set<ID>();
  for (const av of [...product.attributes, ...product.variants.flatMap((v) => v.attributes)]) {
    if (av.attributeId === attribute.id) av.optionIds?.forEach((id) => optionIds.add(id));
  }
  return new Set(attribute.options.filter((o) => optionIds.has(o.id)).map((o) => o.value));
}

function searchableText(product: Product): string {
  const category = categoryById.get(product.categoryId);
  const categoryNames = category ? ancestorsOf(category).map((c) => c.name) : [];
  return [
    product.name,
    brandSummary(product.brandId)?.name ?? "",
    ...categoryNames,
    ...product.tags,
  ]
    .join(" ")
    .toLowerCase();
}

function searchScore(product: Product, terms: string[]): number {
  const name = product.name.toLowerCase();
  return terms.reduce(
    (score, term) => score + (name.startsWith(term) ? 3 : name.includes(term) ? 2 : 1),
    0,
  );
}

function searchTerms(search: string | undefined): string[] {
  return (search ?? "").toLowerCase().split(/\s+/).filter(Boolean);
}

/* ─── Filtering ───────────────────────────────────────────────────────────── */

type FilterKey = "brands" | "price" | `attr:${string}`;

/** Applies the query; `skip` leaves one filter out (used for disjunctive facet counts). */
function filterProducts(query: ProductQuery, skip?: FilterKey): Product[] {
  const terms = searchTerms(query.search);
  const category = query.category ? categoryBySlug.get(query.category) : undefined;
  if (query.category && !category) return [];
  const categoryIds = category ? descendantIds(category.id) : null;
  const brandIds = query.brands?.length
    ? new Set(brands.filter((b) => query.brands!.includes(b.slug)).map((b) => b.id))
    : null;

  return activeProducts.filter((p) => {
    if (categoryIds && !categoryIds.has(p.categoryId)) return false;
    if (terms.length) {
      const text = searchableText(p);
      if (!terms.every((t) => text.includes(t))) return false;
    }
    if (skip !== "brands" && brandIds && (!p.brandId || !brandIds.has(p.brandId))) return false;
    if (skip !== "price") {
      const price = listingVariant(p)?.price ?? 0;
      if (query.minPrice !== undefined && price < query.minPrice) return false;
      if (query.maxPrice !== undefined && price > query.maxPrice) return false;
    }
    if (query.minRating && p.ratingAverage < query.minRating) return false;
    if (query.inStock && !isInStock(p)) return false;
    if (query.featured && !p.isFeatured) return false;
    if (query.ids?.length && !query.ids.includes(p.id)) return false;
    if (query.exclude?.length && query.exclude.includes(p.id)) return false;
    if (query.tags?.length && !query.tags.some((t) => p.tags.includes(t))) return false;
    for (const [code, values] of Object.entries(query.attributes ?? {})) {
      if (skip === `attr:${code}` || !values.length) continue;
      const attribute = attributeByCode.get(code);
      if (!attribute) return false;
      const has = productOptionValues(p, attribute);
      if (!values.some((v) => has.has(v))) return false; // OR within one attribute
    }
    return true;
  });
}

function sortProducts(items: Product[], query: ProductQuery): Product[] {
  const sort = query.sort ?? (query.search ? "relevance" : "best_selling");
  const terms = searchTerms(query.search);
  const price = (p: Product) => listingVariant(p)?.price ?? 0;
  const byDate = (a: Product, b: Product) => b.createdAt.localeCompare(a.createdAt);
  const sorted = [...items];
  switch (sort) {
    case "newest":
      return sorted.sort(byDate);
    case "price_asc":
      return sorted.sort((a, b) => price(a) - price(b));
    case "price_desc":
      return sorted.sort((a, b) => price(b) - price(a));
    case "rating":
      return sorted.sort(
        (a, b) => b.ratingAverage - a.ratingAverage || b.ratingCount - a.ratingCount,
      );
    case "relevance":
      if (terms.length) {
        return sorted.sort(
          (a, b) => searchScore(b, terms) - searchScore(a, terms) || b.soldCount - a.soldCount,
        );
      }
      return sorted.sort(
        (a, b) => Number(b.isFeatured) - Number(a.isFeatured) || b.soldCount - a.soldCount,
      );
    case "best_selling":
    default:
      // In-stock first so sold-out items don't dominate the top of listings.
      return sorted.sort(
        (a, b) => Number(isInStock(b)) - Number(isInStock(a)) || b.soldCount - a.soldCount,
      );
  }
}

export function paginate<T>(items: T[], page = 1, pageSize = DEFAULT_PAGE_SIZE): Paginated<T> {
  const size = Math.min(Math.max(1, Math.floor(pageSize)), MAX_PAGE_SIZE);
  const current = Math.max(1, Math.floor(page));
  const start = (current - 1) * size;
  return {
    items: items.slice(start, start + size),
    page: current,
    pageSize: size,
    total: items.length,
  };
}

/* ─── Public handlers ─────────────────────────────────────────────────────── */

export function listProducts(query: ProductQuery): Paginated<ProductListItem> {
  const result = paginate(sortProducts(filterProducts(query), query), query.page, query.pageSize);
  return { ...result, items: result.items.map(toListItem) };
}

export function getProductFacets(query: ProductQuery): ProductFacets {
  const matched = filterProducts(query);

  // Brand facet: counts ignore the brand filter itself (disjunctive faceting).
  const brandCounts = new Map<ID, number>();
  for (const p of filterProducts(query, "brands")) {
    if (p.brandId) brandCounts.set(p.brandId, (brandCounts.get(p.brandId) ?? 0) + 1);
  }
  const brandFacet: FacetOption[] = [...brandCounts]
    .map(([id, count]) => ({ brand: brandById.get(id)!, count }))
    .filter((x) => x.brand)
    .sort((a, b) => a.brand.name.localeCompare(b.brand.name))
    .map(({ brand, count }) => ({ value: brand.slug, label: brand.name, count }));

  const prices = filterProducts(query, "price").map((p) => listingVariant(p)?.price ?? 0);

  // Which attributes to offer: filterable attributes of the queried category plus those of the
  // (descendant) categories of matching products — so a parent like "Home & Living" still gets
  // its children's filters. Attribute filters are ignored here so that selecting one option
  // never hides the other attribute filters.
  const category = query.category ? categoryBySlug.get(query.category) : undefined;
  const sourceCategories = new Map<ID, Category>(category ? [[category.id, category]] : []);
  for (const p of filterProducts({ ...query, attributes: {} })) {
    const c = categoryById.get(p.categoryId);
    if (c) sourceCategories.set(c.id, c);
  }
  const filterable = new Map<ID, Attribute>();
  for (const c of sourceCategories.values()) {
    for (const ea of effectiveAttributesOf(c))
      if (ea.isFilterable) filterable.set(ea.attribute.id, ea.attribute);
  }

  const attributeFacets: AttributeFacet[] = [];
  for (const attribute of filterable.values()) {
    const pool = filterProducts(query, `attr:${attribute.code}`);
    const options = attribute.options
      .map((option): FacetOption => {
        const count = pool.filter((p) =>
          productOptionValues(p, attribute).has(option.value),
        ).length;
        return {
          value: option.value,
          label: option.label,
          count,
          ...(option.colorHex ? { colorHex: option.colorHex } : {}),
        };
      })
      .filter((o) => o.count > 0);
    if (options.length) {
      attributeFacets.push({
        code: attribute.code,
        name: attribute.name,
        type: attribute.type,
        options,
      });
    }
  }

  return {
    brands: brandFacet,
    price: {
      min: prices.length ? Math.min(...prices) : 0,
      max: prices.length ? Math.max(...prices) : 0,
    },
    attributes: attributeFacets,
    total: matched.length,
  };
}

export function getProduct(slug: string): ProductDetail {
  const product = activeProducts.find((p) => p.slug === slug);
  const category = product ? categoryById.get(product.categoryId) : undefined;
  if (!product || !category) throw notFound("Product");

  const effective = effectiveAttributesOf(category);
  const usedIds = new Set([
    ...product.attributes.map((a) => a.attributeId),
    ...product.variants.flatMap((v) => v.attributes.map((a) => a.attributeId)),
  ]);
  const variantAxisIds = effective
    .filter(
      (ea) =>
        ea.isVariantAxis &&
        product.variants.some((v) => v.attributes.some((a) => a.attributeId === ea.attributeId)),
    )
    .map((ea) => ea.attributeId);

  const brand = brandSummary(product.brandId);
  const specifications: ProductSpecification[] = [
    ...(brand ? [{ label: "Brand", value: brand.name }] : []),
    ...product.attributes.flatMap((av) => {
      const attribute = attributeById.get(av.attributeId);
      if (!attribute) return [];
      const value = av.optionIds?.length
        ? attribute.options
            .filter((o) => av.optionIds!.includes(o.id))
            .map((o) => o.label)
            .join(", ")
        : String(av.value ?? "");
      return value
        ? [{ label: attribute.name, value: attribute.unit ? `${value} ${attribute.unit}` : value }]
        : [];
    }),
    ...(product.variants.length > 1
      ? [{ label: "Available options", value: product.variants.map((v) => v.name).join(", ") }]
      : []),
  ];

  return {
    ...product,
    brand,
    category: breadcrumbOf(category),
    breadcrumbs: breadcrumbsOf(category),
    attributeDefinitions: attributes.filter((a) => usedIds.has(a.id)),
    variantAxisIds,
    specifications,
  };
}

export function getRelatedProducts(productId: ID, limit: number): ProductListItem[] {
  const product = activeProducts.find((p) => p.id === productId);
  if (!product) throw notFound("Product");
  const category = categoryById.get(product.categoryId);
  const parentId = category?.parentId ?? category?.id;
  const pool = parentId ? descendantIds(parentId) : new Set<ID>();
  return activeProducts
    .filter((p) => p.id !== productId && pool.has(p.categoryId))
    .sort(
      (a, b) =>
        Number(b.categoryId === product.categoryId) - Number(a.categoryId === product.categoryId) ||
        b.soldCount - a.soldCount,
    )
    .slice(0, Math.max(0, limit))
    .map(toListItem);
}

export function getSearchSuggestions(term: string): SearchSuggestions {
  const terms = searchTerms(term);
  if (!terms.length || term.trim().length < 2) return { products: [], categories: [], brands: [] };
  const matches = (text: string) => terms.every((t) => text.toLowerCase().includes(t));

  const productHits = sortProducts(filterProducts({ search: term }), {
    search: term,
    sort: "relevance",
  })
    .slice(0, 6)
    .map((p) => {
      const item = toListItem(p);
      return {
        id: item.id,
        slug: item.slug,
        name: item.name,
        image: item.image,
        price: item.price,
      };
    });

  return {
    products: productHits,
    categories: activeCategories
      .filter((c) => matches(c.name))
      .slice(0, 4)
      .map(breadcrumbOf),
    brands: brands
      .filter((b) => matches(b.name))
      .slice(0, 3)
      .map((b) => ({ id: b.id, slug: b.slug, name: b.name })),
  };
}

export function listCategories(): Category[] {
  return [...activeCategories].sort((a, b) => a.position - b.position);
}

export function getCategoryTree(): CategoryNode[] {
  const build = (parentId: ID | null): CategoryNode[] =>
    activeCategories
      .filter((c) => c.parentId === parentId)
      .sort((a, b) => a.position - b.position)
      .map((c) => ({ ...c, children: build(c.id) }));
  return build(null);
}

export function getCategoryByPath(path: string): CategoryDetail {
  const slugs = path.split("/").filter(Boolean);
  const category = categoryBySlug.get(slugs.at(-1) ?? "");
  if (!category) throw notFound("Category");
  const crumbs = breadcrumbsOf(category);
  // The whole path must match the real ancestry: /c/cat/dog-food is a 404.
  if (crumbs.map((c) => c.slug).join("/") !== slugs.join("/")) throw notFound("Category");

  return {
    ...category,
    path: crumbs.at(-1)!.path,
    breadcrumbs: crumbs,
    children: activeCategories
      .filter((c) => c.parentId === category.id)
      .sort((a, b) => a.position - b.position),
    effectiveAttributes: effectiveAttributesOf(category),
  };
}

export function listBrands(): Brand[] {
  return [...brands].sort((a, b) => a.name.localeCompare(b.name));
}

export function getBrand(slug: string): Brand {
  const brand = brands.find((b) => b.slug === slug);
  if (!brand) throw notFound("Brand");
  return brand;
}

export function listAttributes(): Attribute[] {
  return attributes;
}

/* ─── Reviews ─────────────────────────────────────────────────────────────── */

function approvedReviews(productId: ID): Review[] {
  return reviews.filter((r) => r.productId === productId && r.status === "approved");
}

export function listReviews(productId: ID, query: ReviewQuery): Paginated<Review> {
  let items = approvedReviews(productId);
  if (query.rating) items = items.filter((r) => r.rating === query.rating);
  const sort = query.sort ?? "newest";
  items = [...items].sort((a, b) =>
    sort === "rating_desc"
      ? b.rating - a.rating || b.createdAt.localeCompare(a.createdAt)
      : sort === "rating_asc"
        ? a.rating - b.rating || b.createdAt.localeCompare(a.createdAt)
        : b.createdAt.localeCompare(a.createdAt),
  );
  return paginate(items, query.page, query.pageSize ?? 10);
}

export function reviewSummary(productId: ID): ReviewSummary {
  const items = approvedReviews(productId);
  const distribution: ReviewSummary["distribution"] = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  for (const r of items) distribution[r.rating as 1 | 2 | 3 | 4 | 5] += 1;
  const average = items.length
    ? Math.round((items.reduce((s, r) => s + r.rating, 0) / items.length) * 10) / 10
    : 0;
  return { productId, average, count: items.length, distribution };
}
