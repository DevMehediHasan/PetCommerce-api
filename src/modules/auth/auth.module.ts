import { Module } from '@nestjs/common';

import { CustomersModule } from '../customers/customers.module.js';
import { OrdersModule } from '../orders/orders.module.js';
import { OtpModule } from '../otp/otp.module.js';
import { SessionModule } from '../session/session.module.js';
import { AuthController } from './auth.controller.js';
import { AuthService } from './auth.service.js';

@Module({
  imports: [CustomersModule, OtpModule, SessionModule, OrdersModule],
  controllers: [AuthController],
  providers: [AuthService],
})
export class AuthModule {}
