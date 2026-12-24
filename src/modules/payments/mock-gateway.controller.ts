import { Body, Controller, Get, Logger, Param, Post, Res } from '@nestjs/common';
import type { Response } from 'express';

import { formatPrice } from '../../contract/money.js';
import type { Env } from '../../core/config/env.js';
import { API_PREFIX } from '../../core/http/api-prefix.js';
import { SkipCsrf } from '../../core/security/csrf.guard.js';
import { type Clock, InjectClock } from '../../core/time/clock.js';
import { MockGateway, type MockOutcome } from './gateway/mock.gateway.js';
import { PaymentCallbacksService } from './payment-callbacks.service.js';
import { PaymentSessionsService } from './payment-sessions.service.js';

/** The simulated gateway page exists only in development/test with PAYMENT_GATEWAY=mock. */
export const mockGatewayRoutesEnabled = (env: Pick<Env, 'NODE_ENV' | 'PAYMENT_GATEWAY'>) =>
  env.NODE_ENV !== 'production' && env.PAYMENT_GATEWAY === 'mock';

const PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const OUTCOMES: readonly MockOutcome[] = ['success', 'failed', 'cancelled'];

interface MockForm {
  outcome?: unknown;
  ipnDelaySeconds?: unknown;
  duplicateIpn?: unknown;
  skipIpn?: unknown;
  skipReturn?: unknown;
  verifyDownCalls?: unknown;
}

const int = (value: unknown, max: number) => {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) ? Math.min(max, Math.max(0, n)) : 0;
};
const checked = (value: unknown) => value === 'on' || value === 'true' || value === '1';

/**
 * Development-only payment page (replaces a real gateway's hosted page). The customer picks an
 * outcome; the "gateway" records it, posts its signed IPN (optionally delayed, duplicated or
 * skipped) to our own IPN handler, and sends the browser to our return endpoint.
 */
@Controller('payments/mock')
export class MockGatewayController {
  private readonly logger = new Logger(MockGatewayController.name);

  constructor(
    private readonly mock: MockGateway,
    private readonly sessions: PaymentSessionsService,
    private readonly callbacks: PaymentCallbacksService,
    @InjectClock() private readonly clock: Clock,
  ) {}

  @Get(':sessionId')
  async page(@Param('sessionId') sessionId: string, @Res() response: Response) {
    const payment = await this.sessions.findBySessionId(sessionId);
    const state = payment ? await this.mock.state(sessionId) : null;
    response.setHeader('Content-Security-Policy', PAGE_CSP).setHeader('Cache-Control', 'no-store');
    if (!payment || !state) {
      return this.html(
        response,
        404,
        'Payment session not found',
        '<p>This session does not exist.</p>',
      );
    }
    if (state.status !== 'pending') {
      return this.html(
        response,
        410,
        'Already completed',
        `<p>This session is already <b>${escapeHtml(state.status)}</b>.</p>`,
      );
    }
    if (payment.expiresAt && payment.expiresAt < this.clock.now()) {
      return this.html(
        response,
        410,
        'Session expired',
        '<p>This payment session has expired.</p>',
      );
    }
    const action = `/${API_PREFIX}/payments/mock/${encodeURIComponent(sessionId)}`;
    const buttons = OUTCOMES.map(
      (o) =>
        `<button name="outcome" value="${o}">${o === 'success' ? 'Pay' : o === 'failed' ? 'Fail' : 'Cancel'}</button>`,
    ).join(' ');
    return this.html(
      response,
      200,
      'Mock payment gateway',
      `<p>Method: <b>${escapeHtml(payment.method)}</b><br>Amount: <b>${escapeHtml(formatPrice(payment.amount))}</b><br>Session: <code>${escapeHtml(sessionId)}</code></p>
<form method="post" action="${escapeHtml(action)}">
<fieldset><legend>Simulate</legend>
<label>IPN delay (seconds) <input name="ipnDelaySeconds" type="number" min="0" max="600" value="0"></label><br>
<label><input type="checkbox" name="duplicateIpn"> Duplicate IPN (×2)</label><br>
<label><input type="checkbox" name="skipIpn"> Skip IPN (return only)</label><br>
<label><input type="checkbox" name="skipReturn"> Skip return (IPN only)</label><br>
<label>Gateway verify down for the next <input name="verifyDownCalls" type="number" min="0" max="50" value="0"> calls</label>
</fieldset>
<p>${buttons}</p>
</form>`,
    );
  }

  /** Form post from the page above (same origin, dev only: no CSRF token in a plain form). */
  @Post(':sessionId')
  @SkipCsrf()
  async submit(
    @Param('sessionId') sessionId: string,
    @Body() form: MockForm,
    @Res() response: Response,
  ) {
    response.setHeader('Content-Security-Policy', PAGE_CSP).setHeader('Cache-Control', 'no-store');
    const outcome = OUTCOMES.find((o) => o === form?.outcome);
    const payment = await this.sessions.findBySessionId(sessionId);
    if (!outcome || !payment) {
      return this.html(response, 422, 'Invalid request', '<p>Unknown session or outcome.</p>');
    }
    await this.mock.complete(sessionId, outcome);
    const verifyDown = int(form.verifyDownCalls, 50);
    if (verifyDown > 0) await this.mock.failNextVerifies(verifyDown);

    if (!checked(form.skipIpn)) {
      const copies = checked(form.duplicateIpn) ? 2 : 1;
      const delayMs = int(form.ipnDelaySeconds, 600) * 1000;
      for (let i = 0; i < copies; i++) this.postIpnLater(sessionId, delayMs);
    }
    if (checked(form.skipReturn)) {
      return this.html(
        response,
        200,
        'Return skipped',
        '<p>The browser was not sent back. Close this tab.</p>',
      );
    }
    const back = `/${API_PREFIX}/payments/return/mock?session=${encodeURIComponent(sessionId)}`;
    return response.status(303).setHeader('Location', back).end();
  }

  /** The gateway's server-to-server notification, delivered in-process to our IPN handler. */
  private postIpnLater(sessionId: string, delayMs: number) {
    const timer = setTimeout(() => {
      void (async () => {
        const body = await this.mock.ipnBody(sessionId);
        if (!body) return;
        await this.callbacks.ipn('mock', { query: {}, body, headers: {} });
      })().catch((error: Error) => this.logger.warn(`Mock IPN failed: ${error.message}`));
    }, delayMs);
    timer.unref();
  }

  private html(response: Response, status: number, title: string, body: string) {
    response
      .status(status)
      .type('html')
      .send(
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem}button{padding:.5rem 1rem;margin-right:.5rem}fieldset{margin:1rem 0}</style>
</head><body><h1>${escapeHtml(title)}</h1><p><small>Development only — no real money.</small></p>${body}</body></html>`,
      );
  }
}
