import { Module } from '@nestjs/common';

import { OrderClaimsService } from './order-claims.service.js';

@Module({ providers: [OrderClaimsService], exports: [OrderClaimsService] })
export class OrdersModule {}
