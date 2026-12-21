import { describe, expect, it } from 'vitest';

import {
  MAX_CART_LINES,
  MAX_WISHLIST,
  normalizeCartLines,
  normalizeWishlist,
} from './normalize.js';

describe('normalizeCartLines', () => {
  const stock = new Map([
    ['a', 10],
    ['b', 3],
    ['c', 0],
    ['d', 100],
  ]);

  it('adds duplicates (first place kept), caps at stock and the per-item limit, drops unknowns', () => {
    expect(
      normalizeCartLines(
        [
          { variantId: 'a', quantity: 2 },
          { variantId: 'x', quantity: 1 },
          { variantId: 'b', quantity: 2 },
          { variantId: 'a', quantity: 3 },
          { variantId: 'b', quantity: 5 },
          { variantId: 'd', quantity: 50 },
        ],
        stock,
        20,
      ),
    ).toEqual([
      { variantId: 'a', quantity: 5 },
      { variantId: 'b', quantity: 3 },
      { variantId: 'd', quantity: 20 },
    ]);
  });

  it('keeps an out-of-stock line with quantity 1', () => {
    expect(normalizeCartLines([{ variantId: 'c', quantity: 4 }], stock, 20)).toEqual([
      { variantId: 'c', quantity: 1 },
    ]);
  });

  it(`keeps at most ${MAX_CART_LINES} lines`, () => {
    const many = new Map(Array.from({ length: 60 }, (_, i) => [`v${i}`, 5] as const));
    const lines = [...many.keys()].map((variantId) => ({ variantId, quantity: 1 }));
    expect(normalizeCartLines(lines, many, 20)).toHaveLength(MAX_CART_LINES);
  });
});

describe('normalizeWishlist', () => {
  const now = new Date('2026-12-21T06:00:00.000Z');
  const existing = new Set(['p1', 'p2', 'p3']);

  it('one entry per product (earliest wins), newest first, unknown dropped, future clamped', () => {
    expect(
      normalizeWishlist(
        [
          { productId: 'p1', addedAt: '2026-12-10T00:00:00.000Z' },
          { productId: 'p1', addedAt: '2026-12-01T00:00:00.000Z' },
          { productId: 'zz', addedAt: '2026-12-15T00:00:00.000Z' },
          { productId: 'p2', addedAt: '2026-12-05T00:00:00.000Z' },
          { productId: 'p3', addedAt: '2030-01-01T00:00:00.000Z' },
        ],
        existing,
        now,
      ),
    ).toEqual([
      { productId: 'p3', addedAt: '2026-12-21T06:00:00.000Z' },
      { productId: 'p2', addedAt: '2026-12-05T00:00:00.000Z' },
      { productId: 'p1', addedAt: '2026-12-01T00:00:00.000Z' },
    ]);
  });

  it(`keeps the newest ${MAX_WISHLIST}`, () => {
    const ids = Array.from({ length: 120 }, (_, i) => `p${i}`);
    const items = ids.map((productId, i) => ({
      productId,
      addedAt: new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString(),
    }));
    const result = normalizeWishlist(items, new Set(ids), now);
    expect(result).toHaveLength(MAX_WISHLIST);
    expect(result[0]!.productId).toBe('p119');
  });
});
