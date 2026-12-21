import { Injectable } from '@nestjs/common';
import { z } from 'zod';

import { iso } from '../../contract/mappers.js';
import type { CartLine, WishlistItem } from '../../contract/types/index.js';
import { uuidItem } from '../../core/http/query-params.js';
import { lockKey } from '../../core/prisma/locks.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { type Clock, InjectClock } from '../../core/time/clock.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { ProductsService } from '../catalog/products.service.js';
import { SettingsService } from '../settings/settings.service.js';
import { normalizeCartLines, normalizeWishlist } from './normalize.js';

/** Request bodies (the mock's linesSchema / wishlistSchema). */
export const cartLinesSchema = z.object({
  lines: z
    .array(z.object({ variantId: uuidItem, quantity: z.number().int().min(1).max(1000) }))
    .max(200),
});
export const wishlistItemsSchema = z.object({
  items: z.array(z.object({ productId: uuidItem, addedAt: z.iso.datetime() })).max(500),
});

/**
 * The account's saved cart and wishlist (GET/PUT /me/cart, POST /me/cart/merge, same for
 * /me/wishlist). The browser keeps the working copy; these keep it across devices and merge the
 * guest copy at login. Every write replaces the whole list in one transaction, serialized per
 * user. Display only: prices and stock are checked again by /cart/quote and at order time.
 */
@Injectable()
export class CartService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly products: ProductsService,
    private readonly settings: SettingsService,
    @InjectClock() private readonly clock: Clock,
  ) {}

  /* ─── Cart ─── */

  async getCart(userId: string): Promise<CartLine[]> {
    return this.readCart(this.prisma, userId);
  }

  async replaceCart(userId: string, lines: CartLine[]): Promise<CartLine[]> {
    return this.writeCart(userId, () => lines);
  }

  /** Login: saved cart + guest cart, duplicates added together (within stock limits). */
  async mergeCart(userId: string, guest: CartLine[]): Promise<CartLine[]> {
    return this.writeCart(userId, (saved) => [...saved, ...guest]);
  }

  /**
   * After an order from the cart (COD: placed; online: paid): the ordered quantities leave the
   * saved cart. A line with more than was ordered stays with the rest.
   */
  async removeOrdered(userId: string, ordered: readonly CartLine[]): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await lockKey(tx, `cart:${userId}`);
      for (const line of ordered) {
        await tx.cartItem.deleteMany({
          where: { userId, variantId: line.variantId, quantity: { lte: line.quantity } },
        });
        await tx.cartItem.updateMany({
          where: { userId, variantId: line.variantId, quantity: { gt: line.quantity } },
          data: { quantity: { decrement: line.quantity } },
        });
      }
    });
  }

  private async writeCart(
    userId: string,
    combine: (saved: CartLine[]) => CartLine[],
  ): Promise<CartLine[]> {
    const { maxQuantityPerItem } = await this.settings.get('orders');
    return this.prisma.$transaction(async (tx) => {
      await lockKey(tx, `cart:${userId}`);
      const lines = combine(await this.readCart(tx, userId));
      const stock = await this.products.purchasableVariantStock(lines.map((l) => l.variantId));
      const normalized = normalizeCartLines(lines, stock, maxQuantityPerItem);
      await tx.cartItem.deleteMany({ where: { userId } });
      if (normalized.length) {
        await tx.cartItem.createMany({
          data: normalized.map((line, position) => ({ userId, ...line, position })),
        });
      }
      return normalized;
    });
  }

  private async readCart(db: Prisma.TransactionClient, userId: string): Promise<CartLine[]> {
    const rows = await db.cartItem.findMany({
      where: { userId },
      orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
    });
    return rows.map((row) => ({ variantId: row.variantId, quantity: row.quantity }));
  }

  /* ─── Wishlist ─── */

  async getWishlist(userId: string): Promise<WishlistItem[]> {
    return this.readWishlist(this.prisma, userId);
  }

  async replaceWishlist(userId: string, items: WishlistItem[]): Promise<WishlistItem[]> {
    return this.writeWishlist(userId, () => items);
  }

  async mergeWishlist(userId: string, guest: WishlistItem[]): Promise<WishlistItem[]> {
    return this.writeWishlist(userId, (saved) => [...saved, ...guest]);
  }

  private async writeWishlist(
    userId: string,
    combine: (saved: WishlistItem[]) => WishlistItem[],
  ): Promise<WishlistItem[]> {
    return this.prisma.$transaction(async (tx) => {
      await lockKey(tx, `wishlist:${userId}`);
      const items = combine(await this.readWishlist(tx, userId));
      const existing = await this.products.existingProductIds(items.map((i) => i.productId));
      const normalized = normalizeWishlist(items, existing, this.clock.now());
      await tx.wishlistItem.deleteMany({ where: { userId } });
      if (normalized.length) {
        await tx.wishlistItem.createMany({
          data: normalized.map((item) => ({
            userId,
            productId: item.productId,
            addedAt: new Date(item.addedAt),
          })),
        });
      }
      return normalized;
    });
  }

  private async readWishlist(
    db: Prisma.TransactionClient,
    userId: string,
  ): Promise<WishlistItem[]> {
    const rows = await db.wishlistItem.findMany({
      where: { userId },
      orderBy: [{ addedAt: 'desc' }, { productId: 'asc' }],
    });
    return rows.map((row) => ({ productId: row.productId, addedAt: iso(row.addedAt) }));
  }
}
