import type { CartLine, WishlistItem } from '../../contract/types/index.js';

export const MAX_CART_LINES = 50;
export const MAX_WISHLIST = 100;

/**
 * The mock's normalizeLines: duplicate lines are added together (first occurrence keeps its
 * place), unknown or unpurchasable variants are dropped, and each quantity is capped at what can
 * be ordered (stock and per-item limit). Out-of-stock lines stay with quantity 1 so the cart can
 * show why. `stock` holds only purchasable variants.
 */
export function normalizeCartLines(
  lines: readonly CartLine[],
  stock: ReadonlyMap<string, number>,
  maxQuantityPerItem: number,
): CartLine[] {
  const summed = new Map<string, number>();
  for (const line of lines) {
    summed.set(line.variantId, (summed.get(line.variantId) ?? 0) + line.quantity);
  }
  const result: CartLine[] = [];
  for (const [variantId, quantity] of summed) {
    const available = stock.get(variantId);
    if (available === undefined) continue;
    const max = Math.max(1, Math.min(available, maxQuantityPerItem));
    result.push({ variantId, quantity: Math.min(quantity, max) });
  }
  return result.slice(0, MAX_CART_LINES);
}

/**
 * The mock's normalizeWishlist: one entry per product (earliest addedAt wins), newest first, at
 * most 100. Also drops products that no longer exist and moves a future addedAt to `now`.
 */
export function normalizeWishlist(
  items: readonly WishlistItem[],
  existing: ReadonlySet<string>,
  now: Date,
): WishlistItem[] {
  const nowIso = now.toISOString();
  const byProduct = new Map<string, WishlistItem>();
  for (const item of items) {
    if (!existing.has(item.productId)) continue;
    const addedAt = item.addedAt > nowIso ? nowIso : item.addedAt;
    const current = byProduct.get(item.productId);
    if (!current || addedAt < current.addedAt) {
      byProduct.set(item.productId, { productId: item.productId, addedAt });
    }
  }
  return [...byProduct.values()]
    .sort((a, b) => b.addedAt.localeCompare(a.addedAt))
    .slice(0, MAX_WISHLIST);
}
