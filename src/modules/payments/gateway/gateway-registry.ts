import { Injectable, NotFoundException } from '@nestjs/common';

import { InjectEnv } from '../../../core/config/config.module.js';
import type { Env } from '../../../core/config/env.js';
import { MockGateway } from './mock.gateway.js';
import type { OnlineMethod, PaymentGateway } from './payment-gateway.js';

/**
 * Picks the gateway for a new session (by payment method: today every method uses
 * PAYMENT_GATEWAY; later bKash → BkashGateway, card → SSLCommerz, …) and finds the gateway an
 * existing session was created with (payments.gateway), so a session is always verified by
 * the gateway that issued it, even after the configuration changes.
 */
@Injectable()
export class GatewayRegistry {
  private readonly gateways: ReadonlyMap<string, PaymentGateway>;

  constructor(
    mock: MockGateway,
    @InjectEnv() private readonly env: Env,
  ) {
    this.gateways = new Map<string, PaymentGateway>([[mock.name, mock]]);
  }

  forMethod(_method: OnlineMethod): PaymentGateway {
    return this.byName(this.env.PAYMENT_GATEWAY);
  }

  byName(name: string): PaymentGateway {
    const gateway = this.find(name);
    if (!gateway) throw new Error(`Payment gateway "${name}" is not configured`);
    return gateway;
  }

  /** For callback routes: an unknown gateway name is a 404, not a server error. */
  byRoute(name: string): PaymentGateway {
    const gateway = this.find(name);
    if (!gateway) throw new NotFoundException();
    return gateway;
  }

  private find(name: string): PaymentGateway | undefined {
    return this.gateways.get(name);
  }
}
