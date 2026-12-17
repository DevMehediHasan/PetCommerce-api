import {
  Global,
  Inject,
  Injectable,
  Logger,
  Module,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { Redis } from 'ioredis';

import { ENV } from '../config/config.module.js';
import type { Env } from '../config/env.js';

export const REDIS = Symbol('REDIS');

/** Injects the shared ioredis client. */
export const InjectRedis = () => Inject(REDIS);

/**
 * Shared Redis connection (sessions cache, rate limits, OTP state). Commands fail fast while
 * Redis is unreachable (no offline queue) instead of hanging requests; callers decide whether
 * to fail open (global rate limit) or closed (OTP, sessions).
 */
export function createRedis(url: string): Redis {
  const logger = new Logger('Redis');
  const client = new Redis(url, {
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    retryStrategy: (times) => Math.min(times * 200, 5_000),
  });
  client.on('error', (error: Error) => logger.warn(`Redis error: ${error.message}`));
  return client;
}

const READY_TIMEOUT_MS = 2_000;

@Injectable()
class RedisLifecycle implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('Redis');

  constructor(@InjectRedis() private readonly redis: Redis) {}

  /** Waits briefly for the first connection so early requests don't race it; never blocks boot. */
  async onModuleInit(): Promise<void> {
    if (this.redis.status === 'ready') return;
    const ready = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), READY_TIMEOUT_MS).unref();
      this.redis.once('ready', () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    if (!ready) this.logger.warn('Redis not reachable at startup; continuing (degraded).');
  }

  async onModuleDestroy(): Promise<void> {
    await this.redis.quit().catch(() => this.redis.disconnect());
  }
}

@Global()
@Module({
  providers: [
    { provide: REDIS, inject: [ENV], useFactory: (env: Env) => createRedis(env.REDIS_URL) },
    RedisLifecycle,
  ],
  exports: [REDIS],
})
export class RedisModule {}
