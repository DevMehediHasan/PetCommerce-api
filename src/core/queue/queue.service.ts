import {
  Global,
  Injectable,
  Logger,
  Module,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { type JobsOptions, type Processor, Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';

import { InjectEnv } from '../config/config.module.js';
import type { Env } from '../config/env.js';
import { JobHeartbeat, jobsDisabledWarning } from './job-heartbeat.js';

/** Enqueueing never blocks a request for long: on timeout the caller falls back (sweeps). */
const ADD_TIMEOUT_MS = 2_000;
const ERROR_LOG_INTERVAL_MS = 60_000;

/**
 * BullMQ queues and workers (background jobs). Queues and workers get their own Redis
 * connections (BullMQ needs `maxRetriesPerRequest: null` for blocking commands). Producers fail
 * fast while Redis is down — every job has a periodic sweep as a safety net. Workers run only
 * with JOBS_ENABLED (tests turn them off and call the services directly).
 */
@Injectable()
export class QueueService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(QueueService.name);
  private readonly queues = new Map<string, Queue>();
  private readonly workers: Worker[] = [];
  private readonly connections: Redis[] = [];
  private lastErrorLog = 0;

  constructor(@InjectEnv() private readonly env: Env) {}

  onModuleInit(): void {
    const warning = jobsDisabledWarning(this.env);
    if (warning) this.logger.warn(warning);
  }

  get workersEnabled(): boolean {
    return this.env.JOBS_ENABLED;
  }

  private connection(blocking: boolean): Redis {
    const client = new Redis(this.env.REDIS_URL, {
      maxRetriesPerRequest: null,
      enableOfflineQueue: blocking,
      retryStrategy: (times) => Math.min(times * 500, 10_000),
    });
    client.on('error', (error: Error) => this.logError(error));
    this.connections.push(client);
    return client;
  }

  private logError(error: Error): void {
    const now = Date.now();
    if (now - this.lastErrorLog < ERROR_LOG_INTERVAL_MS) return;
    this.lastErrorLog = now;
    this.logger.warn(`Queue Redis error: ${error.message}`);
  }

  private queue(name: string): Queue {
    let queue = this.queues.get(name);
    if (!queue) {
      queue = new Queue(name, {
        connection: this.connection(false),
        defaultJobOptions: { removeOnComplete: 1000, removeOnFail: 5000 },
      });
      queue.on('error', (error: Error) => this.logError(error));
      this.queues.set(name, queue);
    }
    return queue;
  }

  /** Adds a job; throws when Redis is unavailable or slow (callers rely on a sweep then). */
  async add(queueName: string, jobName: string, data: object, options: JobsOptions = {}) {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('queue add timed out')), ADD_TIMEOUT_MS);
    });
    try {
      await Promise.race([this.queue(queueName).add(jobName, data, options), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Removes a waiting/delayed job. Never throws (the job re-checks its work anyway). */
  async remove(queueName: string, jobId: string): Promise<void> {
    try {
      await this.queue(queueName).remove(jobId);
    } catch (error) {
      this.logError(error as Error);
    }
  }

  /** Starts a worker for the queue (no-op unless JOBS_ENABLED). */
  process(queueName: string, processor: Processor, concurrency = 4): void {
    if (!this.workersEnabled) return;
    const worker = new Worker(queueName, processor, {
      connection: this.connection(true),
      concurrency,
    });
    worker.on('error', (error: Error) => this.logError(error));
    worker.on('failed', (job, error) =>
      this.logger.warn(`Job ${job?.name ?? '?'} (${job?.id ?? '?'}) failed: ${error.message}`),
    );
    this.workers.push(worker);
  }

  /** Repeating job (idempotent upsert by id; no-op unless JOBS_ENABLED). Never throws. */
  async repeat(queueName: string, schedulerId: string, everyMs: number, jobName: string) {
    if (!this.workersEnabled) return;
    try {
      await this.queue(queueName).upsertJobScheduler(
        schedulerId,
        { every: everyMs },
        { name: jobName },
      );
    } catch (error) {
      this.logger.warn(`Could not schedule ${schedulerId}: ${(error as Error).message}`);
    }
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.allSettled(this.workers.map((w) => w.close()));
    await Promise.allSettled([...this.queues.values()].map((q) => q.close()));
    await Promise.allSettled(this.connections.map((c) => c.quit().catch(() => c.disconnect())));
  }
}

@Global()
@Module({ providers: [QueueService, JobHeartbeat], exports: [QueueService, JobHeartbeat] })
export class QueueModule {}
