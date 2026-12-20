import { imageAssets } from '../../contract/mappers.js';
import type {
  Attribute,
  AttributeValue,
  BrandSummary,
  ProductListItem,
  ProductSpecification,
} from '../../contract/types/index.js';

/** 0–100, integer: (compare − price) / compare, floored; 0 without a real discount. */
export function discountPercent(price: number, compareAtPrice: number | null | undefined): number {
  if (!compareAtPrice || compareAtPrice <= price || compareAtPrice <= 0) return 0;
  return Math.floor(((compareAtPrice - price) * 100) / compareAtPrice);
}

export const DAY_MS = 86_400_000;

/** "New" badge: created within `newProductDays` of now. */
export function isNewProduct(createdAt: Date, now: Date, newProductDays: number): boolean {
  return now.getTime() - createdAt.getTime() <= newProductDays * DAY_MS;
}

/** Row of the list-item query (products + brand + first two images). */
export interface ListItemRow {
  id: string;
  slug: string;
  name: string;
  listing_price: number | null;
  listing_compare_at_price: number | null;
  rating_average: number;
  rating_count: number;
  in_stock: boolean;
  created_at: Date;
  default_variant_id: string | null;
  variant_count: number;
  brand_id: string | null;
  brand_slug: string | null;
  brand_name: string | null;
  images: unknown;
}

export function toListItem(row: ListItemRow, now: Date, newProductDays: number): ProductListItem {
  const images = imageAssets(row.images);
  const price = row.listing_price ?? 0;
  const compareAtPrice = row.listing_compare_at_price ?? null;
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    image: images[0] ?? null,
    secondaryImage: images[1] ?? null,
    brand: brandSummary(row.brand_id, row.brand_slug, row.brand_name),
    price,
    compareAtPrice,
    discountPercent: discountPercent(price, compareAtPrice),
    ratingAverage: Number(row.rating_average),
    ratingCount: row.rating_count,
    inStock: row.in_stock,
    isNew: isNewProduct(row.created_at, now, newProductDays),
    defaultVariantId: row.default_variant_id,
    variantCount: row.variant_count,
  };
}

export function brandSummary(
  id: string | null,
  slug: string | null,
  name: string | null,
): BrandSummary | null {
  return id && slug && name ? { id, slug, name } : null;
}

/** One attribute value row (product spec or variant axis). */
export interface AttributeValueRow {
  attributeId: string;
  optionId: string | null;
  valueText: string | null;
  valueNumber: { toString(): string } | null;
  valueBool: boolean | null;
}

/**
 * Rows → AttributeValue[] in attribute display order: one entry per attribute, options in their
 * position order (select/multiselect/color) or the single scalar value.
 */
export function toAttributeValues(
  rows: AttributeValueRow[],
  attributes: readonly Attribute[],
): AttributeValue[] {
  const byAttribute = new Map<string, AttributeValueRow[]>();
  for (const row of rows) {
    const list = byAttribute.get(row.attributeId) ?? [];
    list.push(row);
    byAttribute.set(row.attributeId, list);
  }
  const values: AttributeValue[] = [];
  for (const attribute of attributes) {
    const list = byAttribute.get(attribute.id);
    if (!list) continue;
    const optionIds = new Set(list.map((r) => r.optionId).filter((id): id is string => !!id));
    if (optionIds.size) {
      values.push({
        attributeId: attribute.id,
        optionIds: attribute.options.filter((o) => optionIds.has(o.id)).map((o) => o.id),
      });
      continue;
    }
    const row = list[0]!;
    const value =
      row.valueBool ??
      (row.valueNumber !== null ? Number(row.valueNumber.toString()) : row.valueText);
    if (value !== null) values.push({ attributeId: attribute.id, value });
  }
  return values;
}

/** Human-readable specs: Brand, then each spec (labels, unit), then "Available options". */
export function specifications(input: {
  brandName: string | null;
  attributes: AttributeValue[];
  attributeById: ReadonlyMap<string, Attribute>;
  variantNames: string[];
}): ProductSpecification[] {
  const specs: ProductSpecification[] = [];
  if (input.brandName) specs.push({ label: 'Brand', value: input.brandName });
  for (const av of input.attributes) {
    const attribute = input.attributeById.get(av.attributeId);
    if (!attribute) continue;
    const value = av.optionIds?.length
      ? attribute.options
          .filter((o) => av.optionIds!.includes(o.id))
          .map((o) => o.label)
          .join(', ')
      : String(av.value ?? '');
    if (value) {
      specs.push({
        label: attribute.name,
        value: attribute.unit ? `${value} ${attribute.unit}` : value,
      });
    }
  }
  if (input.variantNames.length > 1) {
    specs.push({ label: 'Available options', value: input.variantNames.join(', ') });
  }
  return specs;
}
