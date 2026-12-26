import { Controller, Get } from '@nestjs/common';
import type { Redis } from 'ioredis';

import { AppException } from '../errors/app-exception.js';
import { ErrorCode } from '../errors/error-codes.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { JobHeartbeat } from '../queue/job-heartbeat.js';
import { SkipGlobalRateLimit } from '../rate-limit/rate-limit.decorator.js';
import { InjectRedis } from '../redis/redis.module.js';
import { ReadinessChecks } from './readiness-checks.js';

type CheckStatus = 'up' | 'down';

const CHECK_TIMEOUT_MS = 2_000;

function withTimeout<T>(promise: Promise<T>): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error('timeout')), CHECK_TIMEOUT_MS).unref(),
    ),
  ]);
}

@SkipGlobalRateLimit()
@Controller('health')
export class HealthController {
  constructor(
    private readonly prisma: PrismaService,
    @InjectRedis() private readonly redis: Redis,
    private readonly heartbeat: JobHeartbeat,
    private readonly readiness: ReadinessChecks,
  ) {}

  /** Liveness: the process is up (no dependencies checked). */
  @Get()
  live(): { status: 'ok' } {
    return { status: 'ok' };
  }

  /**
   * Readiness: database and Redis reachable, 503 SERVICE_UNAVAILABLE otherwise. `jobs` shows the
   * last run of each periodic job (any instance); `problems` lists configuration problems such
   * as settings rows that no longer parse (empty lists = fine). Both are informational only and
   * never fail readiness.
   */
  @Get('ready')
  async ready(): Promise<{
    status: 'ok';
    checks: Record<string, CheckStatus>;
    jobs: Record<string, { lastRunAt: string }>;
    revalidation: { pending: number; retrying: number; dead: number } | null;
    problems: Record<string, string[]>;
  }> {
    const [database, redis] = await Promise.all([
      withTimeout(this.prisma.$queryRaw`SELECT 1`).then(
        () => 'up' as const,
        () => 'down' as const,
      ),
      withTimeout(this.redis.ping()).then(
        () => 'up' as const,
        () => 'down' as const,
      ),
    ]);
    const checks = { database, redis };
    if (database === 'down' || redis === 'down') {
      throw new AppException(503, ErrorCode.SERVICE_UNAVAILABLE, 'Service not ready.', { checks });
    }
    const lastRuns = await withTimeout(this.heartbeat.lastRuns()).catch(() => ({}));
    const jobs = Object.fromEntries(
      Object.entries(lastRuns).map(([job, lastRunAt]) => [job, { lastRunAt }]),
    );
    // Storefront revalidation outbox: retrying = the frontend is failing; dead = it refused the
    // request (wrong REVALIDATE_SECRET/URL). Informational only.
    const revalidation = await withTimeout(
      this.prisma.$queryRaw<Array<{ pending: number; retrying: number; dead: number }>>`
        SELECT count(*) FILTER (WHERE dead_at IS NULL)::int AS pending,
               count(*) FILTER (WHERE dead_at IS NULL AND attempts > 0)::int AS retrying,
               count(*) FILTER (WHERE dead_at IS NOT NULL)::int AS dead
        FROM revalidation_outbox`,
    ).then(
      (rows) => rows[0] ?? null,
      () => null,
    );
    const problems = await withTimeout(this.readiness.run()).catch(() => ({
      readiness: ['checks timed out'],
    }));
    return { status: 'ok', checks, jobs, revalidation, problems };
  }
}
