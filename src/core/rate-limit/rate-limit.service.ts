import { Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';

import { InjectRedis } from '../redis/redis.module.js';

export interface RateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  /** Seconds until the window resets. */
  resetSeconds: number;
}

// Atomic fixed window: INCR, set the expiry on the first hit, return count + remaining TTL.
// (Lua instead of PEXPIRE NX so it also works on Redis < 7.)
const HIT_SCRIPT = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then redis.call('PEXPIRE', KEYS[1], ARGV[1]); ttl = tonumber(ARGV[1]) end
return {count, ttl}
`;

/** Redis-backed counters. Keys: `rl:<name>:<subject>`. */
@Injectable()
export class RateLimitService {
  constructor(@InjectRedis() private readonly redis: Redis) {}

  /** Counts one hit. Throws if Redis is unreachable (the caller picks fail-open or closed). */
  async hit(
    name: string,
    subject: string,
    limit: number,
    windowSeconds: number,
  ): Promise<RateLimitResult> {
    const key = `rl:${name}:${subject}`;
    const [count, ttlMs] = (await this.redis.eval(HIT_SCRIPT, 1, key, windowSeconds * 1000)) as [
      number,
      number,
    ];
    return {
      allowed: count <= limit,
      limit,
      remaining: Math.max(0, limit - count),
      resetSeconds: Math.max(1, Math.ceil(ttlMs / 1000)),
    };
  }

  async reset(name: string, subject: string): Promise<void> {
    await this.redis.del(`rl:${name}:${subject}`);
  }
}
