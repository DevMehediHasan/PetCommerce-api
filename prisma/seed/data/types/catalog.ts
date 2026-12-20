// Copied from the frontend repo (src/types/catalog.ts) so the seed reproduces the mock shop exactly.
// Keep in sync by hand when the frontend mocks change. Seed data only — never imported by src/.

import type { ID, ImageAsset, ISODateString, Money, SeoMeta } from './common.js';

/* ─── Attributes (category-driven, nothing product-type specific is hardcoded) ─── */

export type AttributeType = 'select' | 'multiselect' | 'number' | 'text' | 'boolean' | 'color';

export interface AttributeOption {
  id: ID;
  /** URL-safe value used in filters, e.g. "adult", "1-5kg". */
  value: string;
  label: string;
  /** For color attributes. */
  colorHex?: string;
  position: number;
}

export interface Attribute {
  id: ID;
  /** Stable machine code used as the filter key in URLs/API, e.g. "lifeStage", "weight". */
  code: string;
  name: string;
  type: AttributeType;
  /** Display unit for number attributes, e.g. "kg". */
  unit?: string;
  options: AttributeOption[];
}

/** How an attribute is used inside a category. Child categories inherit from ancestors. */
export interface CategoryAttribute {
  attributeId: ID;
  /** Shown as a filter on listing pages. */
  isFilterable: boolean;
  /** Variants of products in this category differ by this attribute (e.g. weight, size). */
  isVariantAxis: boolean;
  position: number;
}

/** Attribute value on a product (spec) or variant (axis value). */
export interface AttributeValue {
  attributeId: ID;
  /** For select / multiselect / color. */
  optionIds?: ID[];
  /** For number / text / boolean. */
  value?: string | number | boolean;
}

/* ─── Categories ─── */

export interface Category {
  id: ID;
  parentId: ID | null;
  slug: string;
  name: string;
  description?: string;
  image?: ImageAsset;
  /** Own attribute config (not including inherited ones). */
  attributes: CategoryAttribute[];
  position: number;
  isActive: boolean;
  isFeatured: boolean;
  /** Offered as a pet type in "My Pets" (admin-managed data, e.g. Dog, Cat). */
  isPetType: boolean;
  seo?: SeoMeta;
}

export interface CategoryNode extends Category {
  children: CategoryNode[];
}

export interface CategoryBreadcrumb {
  id: ID;
  slug: string;
  name: string;
  /** Path from root, e.g. "dog/dog-food/dog-dry-food" → /c/dog/dog-food/dog-dry-food */
  path: string;
}

/** GET /categories/by-path/:path — category with resolved ancestors and effective attributes. */
export interface CategoryDetail extends Category {
  path: string;
  breadcrumbs: CategoryBreadcrumb[];
  children: Category[];
  /** Own + inherited attribute config, resolved with full attribute definitions. */
  effectiveAttributes: Array<CategoryAttribute & { attribute: Attribute }>;
}

/* ─── Brands ─── */

export interface Brand {
  id: ID;
  slug: string;
  name: string;
  logo?: ImageAsset;
  description?: string;
  isFeatured: boolean;
}

export type BrandSummary = Pick<Brand, 'id' | 'slug' | 'name'>;

/* ─── Products ─── */

export type ProductStatus = 'active' | 'draft' | 'archived';

export interface ProductVariant {
  id: ID;
  productId: ID;
  sku: string;
  /** Display name built from axis values, e.g. "1.5 kg" or "Red / M". */
  name: string;
  price: Money;
  /** Original price for showing a discount; null when not discounted. */
  compareAtPrice: Money | null;
  stock: number;
  /** Axis values (attributes marked isVariantAxis in the category). */
  attributes: AttributeValue[];
  image?: ImageAsset;
  isDefault: boolean;
  position: number;
}

export interface Product {
  id: ID;
  slug: string;
  name: string;
  shortDescription: string;
  /** Plain text paragraphs separated by blank lines (rich HTML, if ever added, must be sanitized). */
  description: string;
  categoryId: ID;
  brandId: ID | null;
  images: ImageAsset[];
  /** Non-variant specs, e.g. lifeStage, breedSize, flavor. */
  attributes: AttributeValue[];
  variants: ProductVariant[];
  tags: string[];
  ratingAverage: number;
  ratingCount: number;
  soldCount: number;
  isFeatured: boolean;
  status: ProductStatus;
  seo?: SeoMeta;
  createdAt: ISODateString;
  updatedAt: ISODateString;
}

/** Compact shape for product cards / listings. Prices from the cheapest in-stock variant. */
export interface ProductListItem {
  id: ID;
  slug: string;
  name: string;
  image: ImageAsset | null;
  /** Second gallery image (card hover swap). Null when the product has only one image. */
  secondaryImage: ImageAsset | null;
  brand: BrandSummary | null;
  price: Money;
  compareAtPrice: Money | null;
  /** 0–100, integer, display only. */
  discountPercent: number;
  ratingAverage: number;
  ratingCount: number;
  inStock: boolean;
  /** "New" badge. Decided by the backend (e.g. created within the last 30 days). */
  isNew: boolean;
  /** Variant to add when using "quick add". Null if the product has no purchasable variant. */
  defaultVariantId: ID | null;
  variantCount: number;
}

export interface ProductSpecification {
  label: string;
  value: string;
}

/** GET /products/:slug */
export interface ProductDetail extends Product {
  brand: BrandSummary | null;
  category: CategoryBreadcrumb;
  breadcrumbs: CategoryBreadcrumb[];
  /** Attribute definitions used by this product's specs and variant axes. */
  attributeDefinitions: Attribute[];
  /** Variant axes in display order (e.g. [weight]). */
  variantAxisIds: ID[];
  /** Human-readable specs (resolved labels). */
  specifications: ProductSpecification[];
}

/* ─── Listing query & facets ─── */

export type ProductSort =
  'relevance' | 'newest' | 'price_asc' | 'price_desc' | 'rating' | 'best_selling';

export interface ProductQuery {
  page?: number;
  pageSize?: number;
  sort?: ProductSort;
  /** Category slug; includes all descendant categories. */
  category?: string;
  search?: string;
  /** Brand slugs. */
  brands?: string[];
  minPrice?: Money;
  maxPrice?: Money;
  /** Minimum average rating, 1–5. */
  minRating?: number;
  inStock?: boolean;
  /** Attribute filters: { [attributeCode]: optionValues[] } — OR within a key, AND across keys. */
  attributes?: Record<string, string[]>;
  ids?: ID[];
  tags?: string[];
  featured?: boolean;
  /** Exclude a product (e.g. for related products). */
  exclude?: ID[];
}

export interface FacetOption {
  value: string;
  label: string;
  count: number;
  colorHex?: string;
}

export interface AttributeFacet {
  code: string;
  name: string;
  type: AttributeType;
  options: FacetOption[];
}

/** GET /products/facets — filters available for the current query (dynamic per category). */
export interface ProductFacets {
  brands: FacetOption[];
  price: { min: Money; max: Money };
  attributes: AttributeFacet[];
  /** Product count for the query. */
  total: number;
}

export interface SearchSuggestions {
  products: Array<Pick<ProductListItem, 'id' | 'slug' | 'name' | 'image' | 'price'>>;
  categories: CategoryBreadcrumb[];
  brands: BrandSummary[];
}
