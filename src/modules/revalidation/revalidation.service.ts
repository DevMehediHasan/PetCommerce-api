import { randomUUID } from 'node:crypto';

import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';

import { InjectEnv } from '../../core/config/config.module.js';
import type { Env } from '../../core/config/env.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { JobHeartbeat } from '../../core/queue/job-heartbeat.js';
import { QueueService } from '../../core/queue/queue.service.js';
import { type Clock, InjectClock } from '../../core/time/clock.js';
import { REVALIDATE_BATCH } from './revalidation-outbox.js';

export const REVALIDATION_QUEUE = 'revalidation';
/** Scheduler id and heartbeat name of the periodic sweep. */
export const REVALIDATION_SWEEP_JOB = 'revalidation-sweep';
/** Heartbeat name: time of the last successful POST. */
export const REVALIDATION_SUCCESS = 'revalidation-last-success';

export const REVALIDATION_RULES = {
  /** A kick waits this long, so a burst of saves becomes one POST. */
  debounceMs: 2_000,
  sweepEveryMs: 10_000,
  /** A claim is held this long; a dispatcher that died loses it after that. */
  leaseMs: 60_000,
  requestTimeoutMs: 10_000,
  /** Rows claimed per round, rounds per run. */
  claimLimit: 200,
  maxRounds: 10,
  /**
   * Retry delay: 5 s, 10 s, 20 s … capped at 5 min; there is NO attempt limit (a frontend down
   * for hours loses nothing). Any successful POST pulls every waiting retry forward (the
   * frontend is back), so they go out in the same run instead of after their backoff.
   */
  backoffBaseMs: 5_000,
  backoffMaxMs: 5 * 60_000,
} as const;

export type PostResult = { ok: true } | { ok: false; retry: boolean; error: string };

export interface DispatchResult {
  /** Outbox rows completed (deleted) or discarded (revalidation off). */
  sent: number;
  posts: number;
  failed: number;
}

interface ClaimedRow {
  id: string;
  tags: string[];
}

/**
 * Sends outbox rows to the frontend's POST /api/revalidate.
 *
 * - Claim: rows due and not leased, FOR UPDATE SKIP LOCKED, leased with a fresh token. Only
 *   committed rows are visible, so every POST that follows a claim started after the claimed
 *   rows' transactions committed. Two dispatchers never claim the same row; a dispatcher that
 *   crashes loses its lease after leaseMs and the rows are claimed again (sent twice at worst:
 *   revalidation is idempotent).
 * - Success: the claimed rows are deleted (only while the lease is still ours). A row written
 *   during the POST is not among them and goes out with the next run.
 * - 5xx, 408, 429, timeout, network error: retried with backoff, forever (no attempt cap); a
 *   later successful POST makes them due at once.
 * - Any other 4xx (400 bad body, 401 wrong secret, 404 secret not configured): a configuration
 *   error, logged as an error, rows marked dead (kept for inspection, shown by /health/ready).
 *
 * Kicks go through BullMQ with deduplication keepLastIfActive: a kick while a run is waiting
 * joins it (that run claims later, so it sees the new row); a kick while a run is active
 * schedules one more run. The sweep every 10 s is the safety net (Redis down, lost job).
 */
@Injectable()
export class RevalidationService implements OnModuleInit {
  private readonly logger = new Logger(RevalidationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: QueueService,
    private readonly heartbeat: JobHeartbeat,
    @InjectClock() private readonly clock: Clock,
    @InjectEnv() private readonly env: Env,
  ) {}

  get enabled(): boolean {
    return Boolean(this.env.REVALIDATE_URL && this.env.REVALIDATE_SECRET);
  }

  async onModuleInit(): Promise<void> {
    if (!this.enabled) {
      this.logger.warn(
        'REVALIDATE_URL is not set: storefront cache revalidation is OFF (changes are saved, ' +
          'but the frontend keeps serving cached pages until they expire).',
      );
    }
    this.queue.process(
      REVALIDATION_QUEUE,
      async () => {
        await this.dispatch();
      },
      1,
    );
    await this.queue.repeat(
      REVALIDATION_QUEUE,
      REVALIDATION_SWEEP_JOB,
      REVALIDATION_RULES.sweepEveryMs,
      'sweep',
    );
  }

  /** After a commit that enqueued tags. Never throws (the sweep sends the rows anyway). */
  async kick(): Promise<void> {
    if (!this.queue.workersEnabled) return;
    try {
      await this.queue.add(
        REVALIDATION_QUEUE,
        'dispatch',
        {},
        {
          delay: REVALIDATION_RULES.debounceMs,
          deduplication: { id: 'revalidation-dispatch', keepLastIfActive: true },
        },
      );
    } catch (error) {
      this.logger.debug(`Revalidation kick not queued: ${(error as Error).message}`);
    }
  }

  /** One dispatcher run: claim → POST (batches of 64 tags) → delete or release. */
  async dispatch(post: (tags: string[]) => Promise<PostResult> = (t) => this.post(t)) {
    const result: DispatchResult = { sent: 0, posts: 0, failed: 0 };
    for (let round = 0; round < REVALIDATION_RULES.maxRounds; round++) {
      const token = randomUUID();
      const rows = await this.claim(token);
      if (!rows.length) break;
      const ids = rows.map((row) => row.id);
      if (!this.enabled) {
        // Development without a frontend URL: nothing to send, keep the table small.
        result.sent += await this.complete(ids, token);
        continue;
      }
      const tags = [...new Set(rows.flatMap((row) => row.tags))].sort();
      let failure: Extract<PostResult, { ok: false }> | null = null;
      for (let i = 0; i < tags.length && !failure; i += REVALIDATE_BATCH) {
        const outcome = await post(tags.slice(i, i + REVALIDATE_BATCH));
        result.posts++;
        if (!outcome.ok) failure = outcome;
      }
      if (failure) {
        result.failed += rows.length;
        await this.fail(ids, token, failure);
        break;
      }
      result.sent += await this.complete(ids, token);
      await this.heartbeat.record(REVALIDATION_SUCCESS, this.clock.now());
      await this.retryNow();
    }
    await this.heartbeat.record(REVALIDATION_SWEEP_JOB, this.clock.now());
    return result;
  }

  private async claim(token: string): Promise<ClaimedRow[]> {
    const now = this.clock.now();
    const until = new Date(now.getTime() + REVALIDATION_RULES.leaseMs);
    return this.prisma.$queryRaw<ClaimedRow[]>`
      WITH due AS (
        SELECT id FROM revalidation_outbox
        -- A row never tried (attempts 0) is always due: its next_attempt_at is the database's
        -- now() at insert, which need not agree with this process's clock.
        WHERE dead_at IS NULL AND (attempts = 0 OR next_attempt_at <= ${now})
          AND (claimed_until IS NULL OR claimed_until <= ${now})
        ORDER BY id
        LIMIT ${REVALIDATION_RULES.claimLimit}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE revalidation_outbox o
      SET claim_token = ${token}::uuid, claimed_until = ${until}
      FROM due WHERE o.id = due.id
      RETURNING o.id, o.tags`;
  }

  /** The frontend answered 2xx: rows waiting for a retry are due now (picked up next round). */
  private async retryNow(): Promise<void> {
    const now = this.clock.now();
    await this.prisma.$executeRaw`
      UPDATE revalidation_outbox SET next_attempt_at = ${now}
      WHERE dead_at IS NULL AND attempts > 0 AND next_attempt_at > ${now}
        AND (claimed_until IS NULL OR claimed_until <= ${now})`;
  }

  /**
   * Dead rows (the frontend refused: wrong secret/URL) become pending again — call after the
   * configuration is fixed. Returns how many.
   */
  async requeueDead(db: Prisma.TransactionClient | PrismaService = this.prisma): Promise<number> {
    return db.$executeRaw`
      UPDATE revalidation_outbox
      SET dead_at = NULL, attempts = 0, next_attempt_at = ${this.clock.now()},
          claim_token = NULL, claimed_until = NULL, last_error = NULL
      WHERE dead_at IS NOT NULL`;
  }

  /** GET /admin/revalidate: queue state and the latest failures. */
  async status() {
    const [counts] = await this.prisma.$queryRaw<
      Array<{ pending: number; retrying: number; dead: number; oldest: Date | null }>
    >`
      SELECT count(*) FILTER (WHERE dead_at IS NULL)::int AS pending,
             count(*) FILTER (WHERE dead_at IS NULL AND attempts > 0)::int AS retrying,
             count(*) FILTER (WHERE dead_at IS NOT NULL)::int AS dead,
             min(created_at) FILTER (WHERE dead_at IS NULL) AS oldest
      FROM revalidation_outbox`;
    const failing = await this.prisma.revalidationOutbox.findMany({
      where: { attempts: { gt: 0 } },
      orderBy: { createdAt: 'desc' },
      take: 20,
      select: {
        id: true,
        attempts: true,
        lastError: true,
        deadAt: true,
        createdAt: true,
        tags: true,
      },
    });
    const noRuns: Record<string, string> = {};
    const lastRuns = await this.heartbeat.lastRuns().catch(() => noRuns);
    return {
      enabled: this.enabled,
      pending: counts!.pending,
      retrying: counts!.retrying,
      dead: counts!.dead,
      oldestPendingAt: counts!.oldest?.toISOString() ?? null,
      lastSuccessAt: lastRuns[REVALIDATION_SUCCESS] ?? null,
      failing: failing.map((row) => ({
        id: row.id,
        attempts: row.attempts,
        lastError: row.lastError,
        dead: row.deadAt !== null,
        tagCount: row.tags.length,
        createdAt: row.createdAt.toISOString(),
      })),
    };
  }

  /** Deletes the rows only while our lease holds (a re-claimed row is someone else's now). */
  private complete(ids: string[], token: string): Promise<number> {
    return this.prisma.$executeRaw`
      DELETE FROM revalidation_outbox
      WHERE id = ANY(${ids}::uuid[]) AND claim_token = ${token}::uuid`;
  }

  private async fail(ids: string[], token: string, failure: { retry: boolean; error: string }) {
    const now = this.clock.now();
    if (failure.retry) {
      this.logger.warn(`Storefront revalidation failed, will retry: ${failure.error}`);
      await this.prisma.$executeRaw`
        UPDATE revalidation_outbox
        SET attempts = attempts + 1,
            next_attempt_at = ${now}::timestamptz
              + make_interval(secs => least(${REVALIDATION_RULES.backoffBaseMs}::float8
                  * power(2, least(attempts, 20)), ${REVALIDATION_RULES.backoffMaxMs}) / 1000),
            claim_token = NULL, claimed_until = NULL, last_error = ${failure.error}
        WHERE id = ANY(${ids}::uuid[]) AND claim_token = ${token}::uuid`;
      return;
    }
    this.logger.error(
      `Storefront revalidation refused (${failure.error}): check REVALIDATE_URL and ` +
        'REVALIDATE_SECRET on both sides. The rows are kept as dead in revalidation_outbox.',
    );
    await this.prisma.$executeRaw`
      UPDATE revalidation_outbox
      SET attempts = attempts + 1, dead_at = ${now}, claim_token = NULL, claimed_until = NULL,
          last_error = ${failure.error}
      WHERE id = ANY(${ids}::uuid[]) AND claim_token = ${token}::uuid`;
  }

  /** The HTTP call. The secret goes in a header only, never into a log or error message. */
  async post(tags: string[]): Promise<PostResult> {
    let response: Response;
    try {
      response = await fetch(this.env.REVALIDATE_URL!, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-revalidate-secret': this.env.REVALIDATE_SECRET!,
        },
        body: JSON.stringify({ tags }),
        redirect: 'error',
        signal: AbortSignal.timeout(REVALIDATION_RULES.requestTimeoutMs),
      });
      await response.body?.cancel().catch(() => undefined);
    } catch (error) {
      const name = (error as Error).name;
      return {
        ok: false,
        retry: true,
        error: name === 'TimeoutError' ? 'timeout' : `network error (${name})`,
      };
    }
    if (response.ok) return { ok: true };
    const status = response.status;
    const retry = status >= 500 || status === 408 || status === 429;
    return { ok: false, retry, error: `HTTP ${status}` };
  }
}
