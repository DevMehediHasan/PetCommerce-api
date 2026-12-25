import { Module } from '@nestjs/common';

import { AdminModule } from '../admin/admin.module.js';
import { OrdersModule } from '../orders/orders.module.js';
import { OtpModule } from '../otp/otp.module.js';
import { SessionModule } from '../session/session.module.js';
import { AccountService } from './account.service.js';
import { AdminCustomersController } from './admin/admin-customers.controller.js';
import { AdminCustomersService } from './admin/admin-customers.service.js';
import { CustomersService } from './customers.service.js';
import { MeController } from './me.controller.js';

@Module({
  imports: [AdminModule, SessionModule, OtpModule, OrdersModule],
  controllers: [MeController, AdminCustomersController],
  providers: [CustomersService, AccountService, AdminCustomersService],
  exports: [CustomersService],
})
export class CustomersModule {}
