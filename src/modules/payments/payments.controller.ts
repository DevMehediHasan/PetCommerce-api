import { Body, Controller, Get, HttpCode, Param, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';

import type { PaymentSession } from '../../contract/types/index.js';
import { RateLimit, SkipGlobalRateLimit } from '../../core/rate-limit/rate-limit.decorator.js';
import { SkipCsrf } from '../../core/security/csrf.guard.js';
import { OrdersQueryService } from '../orders/orders-query.service.js';
import {
  CurrentCustomer,
  CustomerAuthGuard,
  type CurrentSession,
} from '../session/customer-auth.guard.js';
import { PaymentCallbacksService } from './payment-callbacks.service.js';
import { PaymentRetryService } from './payment-retry.service.js';

export const PAYMENT_LIMITS = {
  retry: { name: 'payment-retry', limit: 60, windowSeconds: 600 },
  ipn: { name: 'payment-ipn', limit: 600, windowSeconds: 60 },
  return: { name: 'payment-return', limit: 120, windowSeconds: 60 },
} as const;

const callbackRequest = (request: Request) => ({
  query: request.query as Record<string, unknown>,
  body: request.body as unknown,
  headers: request.headers,
});

@Controller('payments')
export class PaymentsController {
  constructor(
    private readonly orders: OrdersQueryService,
    private readonly retries: PaymentRetryService,
    private readonly callbacks: PaymentCallbacksService,
  ) {}

  /** Guest confirmation page: a new session for the same unpaid order (lenient body, mock). */
  @Post('retry')
  @HttpCode(200)
  @RateLimit(PAYMENT_LIMITS.retry)
  async retry(
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ): Promise<PaymentSession> {
    response.setHeader('Cache-Control', 'no-store');
    const token =
      body && typeof body === 'object'
        ? (body as { accessToken?: unknown }).accessToken
        : undefined;
    return this.retries.retry(await this.orders.rowByAccessToken(token));
  }

  /** Gateway → us, server to server. No cookies: CSRF does not apply (signature + verify). */
  @Post('ipn/:gateway')
  @HttpCode(200)
  @SkipCsrf()
  @SkipGlobalRateLimit()
  @RateLimit(PAYMENT_LIMITS.ipn)
  ipn(@Param('gateway') gateway: string, @Req() request: Request) {
    return this.callbacks.ipn(gateway, callbackRequest(request));
  }

  /** The browser back from the gateway (some gateways POST cross-site). 303 to the frontend. */
  @Get('return/:gateway')
  @RateLimit(PAYMENT_LIMITS.return)
  returnGet(@Param('gateway') gateway: string, @Req() request: Request, @Res() response: Response) {
    return this.sendReturn(gateway, request, response);
  }

  @Post('return/:gateway')
  @SkipCsrf()
  @RateLimit(PAYMENT_LIMITS.return)
  returnPost(
    @Param('gateway') gateway: string,
    @Req() request: Request,
    @Res() response: Response,
  ) {
    return this.sendReturn(gateway, request, response);
  }

  private async sendReturn(gateway: string, request: Request, response: Response) {
    const location = await this.callbacks.returned(gateway, callbackRequest(request));
    response
      .status(303)
      .setHeader('Cache-Control', 'no-store')
      .setHeader('Referrer-Policy', 'no-referrer')
      .setHeader('Location', location)
      .end();
  }
}

@Controller('me/orders')
@UseGuards(CustomerAuthGuard)
export class MePaymentsController {
  constructor(
    private readonly orders: OrdersQueryService,
    private readonly retries: PaymentRetryService,
  ) {}

  @Post(':orderNumber/pay')
  @HttpCode(200)
  @RateLimit(PAYMENT_LIMITS.retry)
  async pay(
    @CurrentCustomer() current: CurrentSession,
    @Param('orderNumber') orderNumber: string,
  ): Promise<PaymentSession> {
    return this.retries.retry(await this.orders.ownRow(current.user, orderNumber));
  }
}
