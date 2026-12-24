import { AppException } from '../../../core/errors/app-exception.js';
import { ErrorCode } from '../../../core/errors/error-codes.js';
import type { PermissionCode } from '../../admin/permissions.js';
import { cacheTags, isValidCacheTag } from '../../revalidation/cache-tags.js';
import { notFound, type Tx, versionConflict } from './admin-catalog.shared.js';

/**
 * LOCK ORDER for admin product writes (same as orders, order-locks.ts): variants of the product
 * (id ASC) BEFORE the product row. Writes that change what an order checks under its variant
 * lock (price, deleted variant, product status) lock the variants first; an order holding a
 * variant then only ever waits for the product row, never the other way round.
 */
export async function lockVariants(tx: Tx, productId: string): Promise<void> {
  await tx.$queryRaw`
    SELECT id FROM product_variants WHERE product_id = ${productId}::uuid
    ORDER BY id FOR NO KEY UPDATE`;
}

export interface LockedProduct {
  id: string;
  slug: string;
  name: string;
  status: 'active' | 'draft' | 'archived';
  categoryId: string;
  brandId: string | null;
  version: number;
  publishedAt: Date | null;
}

/**
 * Optimistic lock: bumps products.version only if it still equals `version` (row locked until
 * commit). 404 when missing/deleted, 409 VERSION_CONFLICT { currentVersion } otherwise.
 */
export async function bumpProductVersion(
  tx: Tx,
  id: string,
  version: number,
  now: Date,
): Promise<LockedProduct> {
  const rows = await tx.$queryRaw<LockedProduct[]>`
    UPDATE products SET version = version + 1, updated_at = ${now}
    WHERE id = ${id}::uuid AND version = ${version} AND deleted_at IS NULL
    RETURNING id, slug, name, status::text AS status, category_id AS "categoryId",
      brand_id AS "brandId", version, published_at AS "publishedAt"`;
  if (rows[0]) return rows[0];
  const current = await tx.product.findFirst({
    where: { id, deletedAt: null },
    select: { version: true },
  });
  if (!current) throw notFound('Product');
  throw versionConflict(current.version);
}

/** "dog/dog-food/dry" → ["dog", "dog/dog-food", "dog/dog-food/dry"]. */
export function pathChain(path: string): string[] {
  const parts = path.split('/');
  return parts.map((_, i) => parts.slice(0, i + 1).join('/'));
}

/** Tags of a product's public pages: lists, its page, its category pages, brand lists. */
export function productPageTags(slugs: string[], categoryPaths: string[], brand = false): string[] {
  const tags = [cacheTags.products, ...slugs.map((slug) => cacheTags.product(slug))];
  for (const path of categoryPaths) tags.push(...pathChain(path).map((p) => cacheTags.category(p)));
  if (brand) tags.push(cacheTags.brands);
  return [...new Set(tags)].filter((tag) => isValidCacheTag(tag));
}

/** Plain text (contract: not HTML): control characters removed, newlines normalized. */
export function plainText(value: string): string {
  return (
    value
      .replace(/\r\n?/g, '\n')
      // eslint-disable-next-line no-control-regex -- removing control characters is the point
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
      .trim()
  );
}

export function requirePermission(
  permissions: ReadonlySet<PermissionCode>,
  permission: PermissionCode,
  what: string,
): void {
  if (!permissions.has(permission)) {
    throw new AppException(403, ErrorCode.FORBIDDEN, `You are not allowed to ${what}.`, {
      permission,
    });
  }
}
