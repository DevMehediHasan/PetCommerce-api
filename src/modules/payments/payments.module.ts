import { type DynamicModule, Module } from '@nestjs/common';

import type { Env } from '../../core/config/env.js';
import { CartModule } from '../cart/cart.module.js';
import { OrdersModule } from '../orders/orders.module.js';
import { SessionModule } from '../session/session.module.js';
import { MockGatewayController, mockGatewayRoutesEnabled } from './mock-gateway.controller.js';
import { PaymentCallbacksService } from './payment-callbacks.service.js';
import { PaymentExpiryService } from './payment-expiry.service.js';
import { PaymentReconciliationService } from './payment-reconciliation.service.js';
import { PaymentRetryService } from './payment-retry.service.js';
import { PaymentGatewaysModule } from './payment-sessions.service.js';
import { PaymentSettlementService } from './payment-settlement.service.js';
import { MePaymentsController, PaymentsController } from './payments.controller.js';

/** Settlement, retry/pay, gateway callbacks; the mock gateway page outside production only. */
@Module({})
export class PaymentsModule {
  static forRoot(env: Pick<Env, 'NODE_ENV' | 'PAYMENT_GATEWAY'>): DynamicModule {
    return {
      module: PaymentsModule,
      imports: [PaymentGatewaysModule, OrdersModule, CartModule, SessionModule],
      controllers: [
        PaymentsController,
        MePaymentsController,
        ...(mockGatewayRoutesEnabled(env) ? [MockGatewayController] : []),
      ],
      providers: [
        PaymentSettlementService,
        PaymentRetryService,
        PaymentCallbacksService,
        PaymentExpiryService,
        PaymentReconciliationService,
      ],
      exports: [PaymentSettlementService, PaymentExpiryService, PaymentReconciliationService],
    };
  }
}
