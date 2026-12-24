import { Injectable, Logger } from '@nestjs/common';

import { AppException } from '../../core/errors/app-exception.js';
import { ErrorCode } from '../../core/errors/error-codes.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { type Clock, InjectClock } from '../../core/time/clock.js';
import { AccessTokensService } from '../orders/access-tokens.service.js';
import { OrderPaymentsService, type PaymentOutcome } from '../orders/order-payments.service.js';
import { GatewayRegistry } from './gateway/gateway-registry.js';
import { type CallbackRequest, GatewayUnavailableError } from './gateway/payment-gateway.js';
import { PaymentSessionsService } from './payment-sessions.service.js';
import { PaymentSettlementService, type SettleResult } from './payment-settlement.service.js';

/** The return redirect carries a fresh access token only this long after the session opened. */
export const RETURN_TOKEN_WINDOW_MS = 60 * 60_000;

export function outcomeOf(result: SettleResult): PaymentOutcome {
  switch (result.kind) {
    case 'paid':
      // Settled earlier; a cancelled order means this money is being refunded (late payment).
      return result.order.status === 'cancelled' ? 'processing' : 'success';
    case 'failed':
    case 'cancelled':
      return result.kind;
    case 'not_found':
      return 'failed';
    case 'revived':
      return 'success';
    case 'refund':
      // duplicate: the order is paid; late: cancelled, money goes back; mismatch: not accepted.
      return result.reason === 'duplicate_payment'
        ? 'success'
        : result.reason === 'amount_mismatch'
          ? 'failed'
          : 'processing';
    case 'review':
    case 'pending':
      return 'processing';
  }
}

/** Gateway IPN (server to server) and the browser's return from the gateway. */
@Injectable()
export class PaymentCallbacksService {
  private readonly logger = new Logger(PaymentCallbacksService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateways: GatewayRegistry,
    private readonly sessions: PaymentSessionsService,
    private readonly settlement: PaymentSettlementService,
    private readonly tokens: AccessTokensService,
    private readonly orderPayments: OrderPaymentsService,
    @InjectClock() private readonly clock: Clock,
  ) {}

  /**
   * 200 once the notification is applied (or is about a session we do not know). A bad
   * signature is 400 and changes nothing. If the gateway cannot be asked to verify, 503: the
   * gateway retries its IPN, so the notification is never lost.
   */
  async ipn(gatewayName: string, request: CallbackRequest): Promise<{ received: true }> {
    const gateway = this.gateways.byRoute(gatewayName);
    const parsed = gateway.parseCallback('ipn', request);
    if (!parsed) {
      throw new AppException(400, ErrorCode.VALIDATION_FAILED, 'Unknown payment notification.');
    }
    const payment = await this.sessions.findBySessionId(parsed.sessionId);
    const known = payment?.gateway === gateway.name ? payment : null;
    await this.sessions.recordEvent({
      paymentId: known?.id ?? null,
      orderId: known?.orderId ?? null,
      gateway: gateway.name,
      type: 'ipn',
      dedupeKey: parsed.dedupeKey,
      raw: parsed.raw,
      signatureValid: parsed.signatureValid,
    });
    if (parsed.signatureValid === false) {
      this.logger.warn(`IPN with an invalid signature (gateway ${gateway.name})`);
      throw new AppException(400, ErrorCode.PAYMENT_SIGNATURE_INVALID, 'Invalid signature.');
    }
    if (!known) {
      this.logger.warn(`IPN for an unknown session (gateway ${gateway.name})`);
      return { received: true };
    }
    try {
      await this.settlement.settle(known.sessionId, 'ipn');
    } catch (error) {
      if (!(error instanceof GatewayUnavailableError)) throw error;
      this.logger.warn(`IPN not applied, gateway verify unavailable: ${error.message}`);
      throw new AppException(
        503,
        ErrorCode.SERVICE_UNAVAILABLE,
        'Payment verification is temporarily unavailable.',
      );
    }
    return { received: true };
  }

  /**
   * The browser comes back from the gateway: verify, settle, and send it to a FIXED frontend
   * page (no URL from the request is ever used). A fresh access token is added only within
   * RETURN_TOKEN_WINDOW_MS of the session opening. Verify down or still pending → processing.
   */
  async returned(gatewayName: string, request: CallbackRequest): Promise<string> {
    const gateway = this.gateways.byRoute(gatewayName);
    const parsed = gateway.parseCallback('return', request);
    const payment = parsed ? await this.sessions.findBySessionId(parsed.sessionId) : null;
    if (!parsed || !payment || payment.gateway !== gateway.name) {
      return this.orderPayments.outcomeUrl('failed', null);
    }
    await this.sessions.recordEvent({
      paymentId: payment.id,
      orderId: payment.orderId,
      gateway: gateway.name,
      type: 'redirect',
      dedupeKey: parsed.dedupeKey,
      raw: parsed.raw,
      signatureValid: parsed.signatureValid,
    });

    let outcome: PaymentOutcome;
    try {
      outcome = outcomeOf(await this.settlement.settle(payment.sessionId, 'return'));
    } catch (error) {
      if (!(error instanceof GatewayUnavailableError)) throw error;
      this.logger.warn(`Return not verified, gateway unavailable: ${error.message}`);
      outcome = 'processing';
    }
    const fresh =
      this.clock.now().getTime() - payment.createdAt.getTime() <= RETURN_TOKEN_WINDOW_MS;
    const token = fresh ? await this.tokens.mint(this.prisma, payment.orderId) : null;
    return this.orderPayments.outcomeUrl(outcome, token);
  }
}
