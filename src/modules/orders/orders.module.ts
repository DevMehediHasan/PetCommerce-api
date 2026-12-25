import { Module } from '@nestjs/common';

import { AdminModule } from '../admin/admin.module.js';
import { CartModule } from '../cart/cart.module.js';
import { CouponsModule } from '../coupons/coupons.service.js';
import { LocationsModule } from '../locations/locations.module.js';
import { OtpModule } from '../otp/otp.module.js';
import { PaymentGatewaysModule } from '../payments/payment-sessions.service.js';
import { PricingModule } from '../pricing/pricing.service.js';
import { SessionModule } from '../session/session.module.js';
import { SettingsModule } from '../settings/settings.module.js';
import { AccessTokensService } from './access-tokens.service.js';
import { AdminBlockedPhonesController } from './admin/admin-blocked-phones.controller.js';
import { AdminOrdersController } from './admin/admin-orders.controller.js';
import { AdminOrdersService } from './admin/admin-orders.service.js';
import { BlockedPhonesService } from './blocked-phones.service.js';
import { IdempotencyService } from './idempotency.service.js';
import { OrderClaimsService } from './order-claims.service.js';
import { OrderCreateService } from './order-create.service.js';
import { OrderExpiryService } from './order-expiry.service.js';
import { OrderPaymentsService } from './order-payments.service.js';
import { OrderPurchasesService } from './order-purchases.service.js';
import { OrderReleaseService } from './order-release.service.js';
import { MeOrdersController, OrdersController } from './orders.controller.js';
import { OrdersQueryService } from './orders-query.service.js';

@Module({
  imports: [
    AdminModule,
    CartModule,
    CouponsModule,
    LocationsModule,
    OtpModule,
    PaymentGatewaysModule,
    PricingModule,
    SessionModule,
    SettingsModule,
  ],
  controllers: [
    OrdersController,
    MeOrdersController,
    AdminOrdersController,
    AdminBlockedPhonesController,
  ],
  providers: [
    AccessTokensService,
    AdminOrdersService,
    BlockedPhonesService,
    IdempotencyService,
    OrderClaimsService,
    OrderCreateService,
    OrderExpiryService,
    OrderPaymentsService,
    OrderPurchasesService,
    OrderReleaseService,
    OrdersQueryService,
  ],
  exports: [
    AdminOrdersService,
    BlockedPhonesService,
    OrderClaimsService,
    OrderPurchasesService,
    OrderExpiryService,
    OrderReleaseService,
    AccessTokensService,
    OrderPaymentsService,
    OrdersQueryService,
    IdempotencyService,
  ],
})
export class OrdersModule {}
