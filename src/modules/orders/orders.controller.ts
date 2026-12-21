import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';

import type {
  CartQuote,
  CreateOrderResponse,
  Order,
  OrderSummary,
  OrderTracking,
  Paginated,
} from '../../contract/types/index.js';
import { RateLimit } from '../../core/rate-limit/rate-limit.decorator.js';
import {
  CurrentCustomer,
  CustomerAuthGuard,
  type CurrentSession,
  resolveCustomer,
} from '../session/customer-auth.guard.js';
import { SessionService } from '../session/session.service.js';
import { PricingService } from '../pricing/pricing.service.js';
import { OrderCreateService } from './order-create.service.js';
import { OrdersQueryService, trackSchema } from './orders-query.service.js';

/** Per-IP limits (CGNAT: loose; captcha + hoarding guards are the main protection). */
export const ORDER_LIMITS = {
  create: { name: 'order-create', limit: 60, windowSeconds: 3600 },
  quote: { name: 'cart-quote', limit: 120, windowSeconds: 60 },
  access: { name: 'order-access', limit: 60, windowSeconds: 60 },
  track: { name: 'order-track', limit: 30, windowSeconds: 600, failClosed: true },
} as const;

const quoteSchema = z.object({
  items: z
    .array(z.object({ variantId: z.string().min(1).max(64), quantity: z.number().int().max(1000) }))
    .max(100),
  couponCode: z.string().max(64).optional(),
  shippingZone: z.enum(['inside_dhaka', 'outside_dhaka']).optional(),
});

@Controller()
export class OrdersController {
  constructor(
    private readonly create: OrderCreateService,
    private readonly query: OrdersQueryService,
    private readonly pricing: PricingService,
    private readonly sessions: SessionService,
  ) {}

  /** Display-only pricing; logged-in customers also get the per-customer coupon checks. */
  @Post('cart/quote')
  @HttpCode(200)
  @RateLimit(ORDER_LIMITS.quote)
  async quote(
    @Body({ schema: quoteSchema }) body: z.output<typeof quoteSchema>,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<CartQuote> {
    const customer = await resolveCustomer(this.sessions, request, response);
    const user = customer?.user;
    const result = await this.pricing.price(
      { items: body.items, couponCode: body.couponCode, zone: body.shippingZone ?? null },
      user
        ? {
            phone: user.phone,
            userId: user.id,
            hasPreviousOrder: () => this.create.hasPreviousOrder(undefined, user.phone, user.id),
          }
        : null,
    );
    return result.quote;
  }

  @Post('orders')
  @HttpCode(201)
  @RateLimit(ORDER_LIMITS.create)
  async placeOrder(
    @Headers('idempotency-key') idempotencyKey: string | undefined,
    @Body() body: unknown,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<CreateOrderResponse> {
    const customer = await resolveCustomer(this.sessions, request, response);
    response.setHeader('Cache-Control', 'no-store');
    return this.create.create(idempotencyKey, body, { user: customer?.user ?? null, request });
  }

  /** POST (not GET): the secret never lands in URLs or access logs. Lenient body (mock). */
  @Post('orders/access')
  @HttpCode(200)
  @RateLimit(ORDER_LIMITS.access)
  async access(
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ): Promise<Order> {
    response.setHeader('Cache-Control', 'no-store');
    // Like the mock: anything that is not a known token is the same 404.
    const token =
      body && typeof body === 'object'
        ? (body as { accessToken?: unknown }).accessToken
        : undefined;
    return this.query.byAccessToken(token);
  }

  @Post('orders/track')
  @HttpCode(200)
  @RateLimit(ORDER_LIMITS.track)
  async track(
    @Body({ schema: trackSchema }) body: z.output<typeof trackSchema>,
    @Res({ passthrough: true }) response: Response,
  ): Promise<OrderTracking> {
    response.setHeader('Cache-Control', 'no-store');
    return this.query.track(body);
  }
}

@Controller('me/orders')
@UseGuards(CustomerAuthGuard)
export class MeOrdersController {
  constructor(private readonly query: OrdersQueryService) {}

  @Get()
  list(
    @CurrentCustomer() current: CurrentSession,
    @Query() query: Record<string, unknown>,
  ): Promise<Paginated<OrderSummary>> {
    return this.query.listMine(current.user, query);
  }

  @Get(':orderNumber')
  get(
    @CurrentCustomer() current: CurrentSession,
    @Param('orderNumber') orderNumber: string,
  ): Promise<Order> {
    return this.query.getMine(current.user, orderNumber);
  }

  @Post(':orderNumber/cancel')
  @HttpCode(200)
  cancel(
    @CurrentCustomer() current: CurrentSession,
    @Param('orderNumber') orderNumber: string,
  ): Promise<Order> {
    return this.query.cancelMine(current.user, orderNumber);
  }
}
