import { Injectable, Logger } from '@nestjs/common';

import { JobHeartbeat } from '../../core/queue/job-heartbeat.js';
import { type Clock, InjectClock } from '../../core/time/clock.js';
import { GATEWAY_TIMEOUTS } from './gateway/payment-gateway.js';
import { PaymentSessionsService } from './payment-sessions.service.js';
import { PaymentSettlementService, type SettleResult } from './payment-settlement.service.js';

/** Scheduler id and heartbeat name (shown by /health/ready). */
export const RECONCILE_JOB = 'payments-reconcile';
export const RECONCILE_BATCH = 100;

export interface ReconcileReport {
  checked: number;
  settled: Partial<Record<SettleResult['kind'], number>>;
  unavailable: number;
}

/**
 * Catches money whose IPN never came: sessions without a final gateway answer from the last
 * 24 h that nobody is paying right now (superseded by a retry, cancelled with the order,
 * expired, or of an order that is already paid) are verified every ~10 minutes and settled
 * (paid → order paid, revive or refund). Batch-limited; overlapping runs claim different
 * sessions (SKIP LOCKED) and settle() is idempotent anyway.
 */
@Injectable()
export class PaymentReconciliationService {
  private readonly logger = new Logger(PaymentReconciliationService.name);

  constructor(
    private readonly sessions: PaymentSessionsService,
    private readonly settlement: PaymentSettlementService,
    private readonly heartbeat: JobHeartbeat,
    @InjectClock() private readonly clock: Clock,
  ) {}

  async run(limit = RECONCILE_BATCH): Promise<ReconcileReport> {
    const report: ReconcileReport = { checked: 0, settled: {}, unavailable: 0 };
    for (const payment of await this.sessions.claimForReconciliation(this.clock.now(), limit)) {
      report.checked++;
      try {
        const verified = await this.sessions.verify(payment, GATEWAY_TIMEOUTS.verify);
        const result = await this.settlement.settle(payment.sessionId, 'reconcile', verified);
        report.settled[result.kind] = (report.settled[result.kind] ?? 0) + 1;
      } catch (error) {
        report.unavailable++;
        this.logger.warn(`Reconcile ${payment.sessionId}: ${(error as Error).message}`);
      }
    }
    await this.heartbeat.record(RECONCILE_JOB, this.clock.now());
    return report;
  }
}
