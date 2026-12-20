import { z } from 'zod';

/**
 * Strict response schemas written from the frontend types (src/contract/types): an extra key
 * (e.g. a leaked mediaId or internal column) or a wrong type fails the contract test.
 */

const id = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const isoDate = z.iso.datetime();
const money = z.number().int().min(0);

export const imageAsset = z.strictObject({
  url: z.string(),
  alt: z.string(),
  width: z.number().int(),
  height: z.number().int(),
});

const seo = z.strictObject({ title: z.string().optional(), description: z.string().optional() });

export const paginated = <T extends z.ZodType>(item: T) =>
  z.strictObject({
    items: z.array(item),
    page: z.number().int().min(1),
    pageSize: z.number().int().min(1),
    total: z.number().int().min(0),
  });

const attributeType = z.enum(['select', 'multiselect', 'number', 'text', 'boolean', 'color']);

export const attribute = z.strictObject({
  id,
  code: z.string(),
  name: z.string(),
  type: attributeType,
  unit: z.string().optional(),
  options: z.array(
    z.strictObject({
      id,
      value: z.string(),
      label: z.string(),
      colorHex: z.string().optional(),
      position: z.number().int(),
    }),
  ),
});

const categoryAttribute = z.strictObject({
  attributeId: id,
  isFilterable: z.boolean(),
  isVariantAxis: z.boolean(),
  position: z.number().int(),
});

const categoryShape = {
  id,
  parentId: id.nullable(),
  slug: z.string(),
  name: z.string(),
  description: z.string().optional(),
  image: imageAsset.optional(),
  attributes: z.array(categoryAttribute),
  position: z.number().int(),
  isActive: z.boolean(),
  isFeatured: z.boolean(),
  isPetType: z.boolean(),
  seo: seo.optional(),
};

export const category = z.strictObject(categoryShape);

export const categoryNode: z.ZodType = z.lazy(() =>
  z.strictObject({ ...categoryShape, children: z.array(categoryNode) }),
);

export const breadcrumb = z.strictObject({
  id,
  slug: z.string(),
  name: z.string(),
  path: z.string(),
});

export const categoryDetail = z.strictObject({
  ...categoryShape,
  path: z.string(),
  breadcrumbs: z.array(breadcrumb),
  children: z.array(category),
  effectiveAttributes: z.array(categoryAttribute.extend({ attribute })),
});

export const brand = z.strictObject({
  id,
  slug: z.string(),
  name: z.string(),
  logo: imageAsset.optional(),
  description: z.string().optional(),
  isFeatured: z.boolean(),
});

const brandSummary = z.strictObject({ id, slug: z.string(), name: z.string() });

export const productListItem = z.strictObject({
  id,
  slug: z.string(),
  name: z.string(),
  image: imageAsset.nullable(),
  secondaryImage: imageAsset.nullable(),
  brand: brandSummary.nullable(),
  price: money,
  compareAtPrice: money.nullable(),
  discountPercent: z.number().int().min(0).max(100),
  ratingAverage: z.number().min(0).max(5),
  ratingCount: z.number().int().min(0),
  inStock: z.boolean(),
  isNew: z.boolean(),
  defaultVariantId: id.nullable(),
  variantCount: z.number().int().min(0),
});

const attributeValue = z.strictObject({
  attributeId: id,
  optionIds: z.array(id).optional(),
  value: z.union([z.string(), z.number(), z.boolean()]).optional(),
});

export const productDetail = z.strictObject({
  id,
  slug: z.string(),
  name: z.string(),
  shortDescription: z.string(),
  description: z.string(),
  categoryId: id,
  brandId: id.nullable(),
  images: z.array(imageAsset),
  attributes: z.array(attributeValue),
  variants: z.array(
    z.strictObject({
      id,
      productId: id,
      sku: z.string(),
      name: z.string(),
      price: money,
      compareAtPrice: money.nullable(),
      stock: z.number().int(),
      attributes: z.array(attributeValue),
      image: imageAsset.optional(),
      isDefault: z.boolean(),
      position: z.number().int(),
    }),
  ),
  tags: z.array(z.string()),
  ratingAverage: z.number(),
  ratingCount: z.number().int(),
  soldCount: z.number().int(),
  isFeatured: z.boolean(),
  status: z.enum(['active', 'draft', 'archived']),
  seo: seo.optional(),
  createdAt: isoDate,
  updatedAt: isoDate,
  brand: brandSummary.nullable(),
  category: breadcrumb,
  breadcrumbs: z.array(breadcrumb),
  attributeDefinitions: z.array(attribute),
  variantAxisIds: z.array(id),
  specifications: z.array(z.strictObject({ label: z.string(), value: z.string() })),
});

const facetOption = z.strictObject({
  value: z.string(),
  label: z.string(),
  count: z.number().int().min(1),
  colorHex: z.string().optional(),
});

export const productFacets = z.strictObject({
  brands: z.array(facetOption),
  price: z.strictObject({ min: money, max: money }),
  attributes: z.array(
    z.strictObject({
      code: z.string(),
      name: z.string(),
      type: attributeType,
      options: z.array(facetOption),
    }),
  ),
  total: z.number().int().min(0),
});

export const searchSuggestions = z.strictObject({
  products: z.array(
    z.strictObject({
      id,
      slug: z.string(),
      name: z.string(),
      image: imageAsset.nullable(),
      price: money,
    }),
  ),
  categories: z.array(breadcrumb),
  brands: z.array(brandSummary),
});

export const review = z.strictObject({
  id,
  productId: id,
  userId: id.nullable(),
  authorName: z.string(),
  rating: z.number().int().min(1).max(5),
  title: z.string().optional(),
  body: z.string(),
  images: z.array(imageAsset),
  isVerifiedPurchase: z.boolean(),
  status: z.enum(['pending', 'approved', 'rejected']),
  createdAt: isoDate,
});

export const reviewSummary = z.strictObject({
  productId: z.string(),
  average: z.number(),
  count: z.number().int(),
  distribution: z.strictObject({
    1: z.number().int(),
    2: z.number().int(),
    3: z.number().int(),
    4: z.number().int(),
    5: z.number().int(),
  }),
});

export const division = z.strictObject({ id, name: z.string() });
export const district = z.strictObject({
  id,
  divisionId: id,
  name: z.string(),
  shippingZone: z.enum(['inside_dhaka', 'outside_dhaka']).nullable(),
});
export const area = z.strictObject({
  id,
  districtId: id,
  name: z.string(),
  shippingZone: z.enum(['inside_dhaka', 'outside_dhaka']),
});

export const banner = z.strictObject({
  id,
  title: z.string(),
  subtitle: z.string().optional(),
  image: imageAsset,
  mobileImage: imageAsset.optional(),
  href: z.string(),
  ctaLabel: z.string().optional(),
  placement: z.enum(['home_hero', 'home_promo']),
  position: z.number().int(),
  startsAt: isoDate.nullable(),
  endsAt: isoDate.nullable(),
  isActive: z.boolean(),
});

export const flashSaleDetail = z.strictObject({
  id,
  title: z.string(),
  startsAt: isoDate,
  endsAt: isoDate,
  productIds: z.array(id),
  products: z.array(productListItem),
});

const blogCategoryRef = z.strictObject({ id, slug: z.string(), name: z.string() });

export const blogCategory = blogCategoryRef.extend({ description: z.string().nullable() });

const blogSummaryShape = {
  id,
  slug: z.string(),
  title: z.string(),
  excerpt: z.string(),
  cover: imageAsset,
  category: blogCategoryRef,
  publishedAt: isoDate,
  readingMinutes: z.number().int(),
};

export const blogPostSummary = z.strictObject(blogSummaryShape);

export const blogPost = z.strictObject({
  ...blogSummaryShape,
  author: z.strictObject({
    name: z.string(),
    title: z.string().nullable(),
    avatar: imageAsset.nullable(),
  }),
  updatedAt: isoDate,
  contentHtml: z.string(),
  tags: z.array(z.string()),
  productIds: z.array(id),
  seo: seo.nullable(),
});

export const errorBody = z.strictObject({
  code: z.string(),
  message: z.string(),
  details: z.record(z.string(), z.unknown()).optional(),
});
