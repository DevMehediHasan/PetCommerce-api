import { Body, Controller, Get, HttpCode, Post, Put, UseGuards } from '@nestjs/common';
import type { z } from 'zod';

import type { CartLine, WishlistItem } from '../../contract/types/index.js';
import {
  CurrentCustomer,
  CustomerAuthGuard,
  type CurrentSession,
} from '../session/customer-auth.guard.js';
import { CartService, cartLinesSchema, wishlistItemsSchema } from './cart.service.js';

type LinesBody = z.output<typeof cartLinesSchema>;
type ItemsBody = z.output<typeof wishlistItemsSchema>;

@Controller('me')
@UseGuards(CustomerAuthGuard)
export class CartController {
  constructor(private readonly cart: CartService) {}

  @Get('cart')
  getCart(@CurrentCustomer() current: CurrentSession): Promise<CartLine[]> {
    return this.cart.getCart(current.user.id);
  }

  @Put('cart')
  replaceCart(
    @CurrentCustomer() current: CurrentSession,
    @Body({ schema: cartLinesSchema }) body: LinesBody,
  ): Promise<CartLine[]> {
    return this.cart.replaceCart(current.user.id, body.lines);
  }

  @Post('cart/merge')
  @HttpCode(200)
  mergeCart(
    @CurrentCustomer() current: CurrentSession,
    @Body({ schema: cartLinesSchema }) body: LinesBody,
  ): Promise<CartLine[]> {
    return this.cart.mergeCart(current.user.id, body.lines);
  }

  @Get('wishlist')
  getWishlist(@CurrentCustomer() current: CurrentSession): Promise<WishlistItem[]> {
    return this.cart.getWishlist(current.user.id);
  }

  @Put('wishlist')
  replaceWishlist(
    @CurrentCustomer() current: CurrentSession,
    @Body({ schema: wishlistItemsSchema }) body: ItemsBody,
  ): Promise<WishlistItem[]> {
    return this.cart.replaceWishlist(current.user.id, body.items);
  }

  @Post('wishlist/merge')
  @HttpCode(200)
  mergeWishlist(
    @CurrentCustomer() current: CurrentSession,
    @Body({ schema: wishlistItemsSchema }) body: ItemsBody,
  ): Promise<WishlistItem[]> {
    return this.cart.mergeWishlist(current.user.id, body.items);
  }
}
