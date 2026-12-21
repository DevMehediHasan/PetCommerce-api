import { Module } from '@nestjs/common';

import { OrdersModule } from '../orders/orders.module.js';
import { OtpModule } from '../otp/otp.module.js';
import { SessionModule } from '../session/session.module.js';
import { AccountService } from './account.service.js';
import { CustomersService } from './customers.service.js';
import { MeController } from './me.controller.js';

@Module({
  imports: [SessionModule, OtpModule, OrdersModule],
  controllers: [MeController],
  providers: [CustomersService, AccountService],
  exports: [CustomersService],
})
export class CustomersModule {}
