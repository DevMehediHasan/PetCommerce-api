import { Module } from '@nestjs/common';

import { OrderClaimsService } from './order-claims.service.js';
import { OrderPurchasesService } from './order-purchases.service.js';

@Module({
  providers: [OrderClaimsService, OrderPurchasesService],
  exports: [OrderClaimsService, OrderPurchasesService],
})
export class OrdersModule {}
