import { Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';

import type { Env } from '../config/env.js';
import { InjectRedis } from '../redis/redis.module.js';

/** Redis hash: job name → ISO time of its last completed run (shared by every instance). */
const HEARTBEAT_KEY = 'jobs:last-run';

/** Production with no job workers in this process: say so loudly at startup (not fatal). */
export function jobsDisabledWarning(env: Pick<Env, 'NODE_ENV' | 'JOBS_ENABLED'>): string | null {
  if (env.NODE_ENV !== 'production' || env.JOBS_ENABLED) return null;
  return (
    'JOBS_ENABLED=false: this process runs no background jobs (unpaid order expiry, sweeps). ' +
    'Make sure a worker process with JOBS_ENABLED=true is running, or unpaid orders will keep ' +
    'their stock forever.'
  );
}

/**
 * Last-run times of periodic jobs, for /health/ready (informational: an old time never makes
 * the instance unready — another instance may be the one running the jobs).
 */
@Injectable()
export class JobHeartbeat {
  constructor(@InjectRedis() private readonly redis: Redis) {}

  /** Never throws: a missed heartbeat must not fail the job. */
  async record(job: string, at: Date): Promise<void> {
    await this.redis.hset(HEARTBEAT_KEY, job, at.toISOString()).catch(() => undefined);
  }

  async lastRuns(): Promise<Record<string, string>> {
    return this.redis.hgetall(HEARTBEAT_KEY);
  }
}
