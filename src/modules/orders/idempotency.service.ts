import { Injectable } from '@nestjs/common';

import { AppException } from '../../core/errors/app-exception.js';
import { ErrorCode } from '../../core/errors/error-codes.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { sha256Hex } from '../../core/security/hashing.js';
import { type Clock, InjectClock } from '../../core/time/clock.js';
import type { Prisma } from '../../generated/prisma/client.js';

/** A claimed key blocks duplicates this long; a crashed request's claim is then taken over. */
export const IDEMPOTENCY_LOCK_SECONDS = 60;
export const IDEMPOTENCY_TTL_HOURS = 24;
export const IDEMPOTENCY_KEY = /^[A-Za-z0-9_.:-]{1,100}$/;

/** JSON with object keys sorted at every level: equal bodies → equal fingerprints. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export const fingerprintOf = (body: unknown) => sha256Hex(canonicalJson(body));

/**
 * A claim of a key. `lockedUntil` is the fencing value: a takeover writes a new one, so a slow
 * request whose claim was taken over can neither complete nor release the key any more.
 */
export interface IdempotencyClaim {
  id: string;
  lockedUntil: Date;
}

export type Claim<T> = ({ kind: 'new' } & IdempotencyClaim) | { kind: 'replayed'; result: T };

interface KeyRow {
  id: string;
  fingerprint: string;
  status: 'in_progress' | 'completed';
  order_id: string | null;
  locked_until: Date | null;
  expires_at: Date;
}

/**
 * Idempotency-Key handling for POST /orders (table idempotency_keys, unique (scope, key)).
 *   new key                         → claim it (in_progress) and create the order
 *   same key, different body        → 422 IDEMPOTENCY_KEY_REUSED
 *   same key, still being processed → 409 IDEMPOTENCY_IN_PROGRESS (claim older than 60 s:
 *                                     the request died, take it over)
 *   same key, completed             → replay (onReplay, under the key's row lock); an order
 *                                     that was cancelled/expired meanwhile → start over
 * The order transaction marks the key completed (complete()) in the same commit as the order.
 */
@Injectable()
export class IdempotencyService {
  constructor(
    private readonly prisma: PrismaService,
    @InjectClock() private readonly clock: Clock,
  ) {}

  async claim<T>(
    scope: string,
    key: string,
    fingerprint: string,
    onReplay: (tx: Prisma.TransactionClient, orderId: string) => Promise<T | null>,
  ): Promise<Claim<T>> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const now = this.clock.now();
      const lockedUntil = new Date(now.getTime() + IDEMPOTENCY_LOCK_SECONDS * 1000);
      const expiresAt = new Date(now.getTime() + IDEMPOTENCY_TTL_HOURS * 3_600_000);
      const inserted = await this.prisma.$queryRaw<Array<{ id: string }>>`
        INSERT INTO idempotency_keys
          (scope, key, fingerprint, status, locked_until, created_at, expires_at)
        VALUES (${scope}, ${key}, ${fingerprint}, 'in_progress', ${lockedUntil}, ${now}, ${expiresAt})
        ON CONFLICT (scope, key) DO NOTHING
        RETURNING id`;
      if (inserted[0]) return { kind: 'new', id: inserted[0].id, lockedUntil };

      const outcome = await this.prisma.$transaction(async (tx): Promise<Claim<T> | 'retry'> => {
        const [row] = await tx.$queryRaw<KeyRow[]>`
          SELECT id, fingerprint, status, order_id, locked_until, expires_at
          FROM idempotency_keys WHERE scope = ${scope} AND key = ${key} FOR UPDATE`;
        if (!row) return 'retry'; // released by a failed request a moment ago
        const restart = async (): Promise<Claim<T>> => {
          await tx.$executeRaw`
            UPDATE idempotency_keys SET fingerprint = ${fingerprint}, status = 'in_progress',
              order_id = NULL, locked_until = ${lockedUntil}, expires_at = ${expiresAt}
            WHERE id = ${row.id}::uuid`;
          return { kind: 'new', id: row.id, lockedUntil };
        };
        if (row.expires_at < now) return restart();
        if (row.fingerprint !== fingerprint) {
          throw new AppException(
            422,
            ErrorCode.IDEMPOTENCY_KEY_REUSED,
            'This checkout was already submitted with different details.',
          );
        }
        if (row.status === 'in_progress' || !row.order_id) {
          if (row.locked_until && row.locked_until > now) {
            throw new AppException(
              409,
              ErrorCode.IDEMPOTENCY_IN_PROGRESS,
              'Your order is already being placed. Please wait a moment.',
              { retryAfterSeconds: 2 },
            );
          }
          return restart();
        }
        const result = await onReplay(tx, row.order_id);
        return result === null ? restart() : { kind: 'replayed', result };
      });
      if (outcome !== 'retry') return outcome;
    }
    throw new AppException(
      409,
      ErrorCode.IDEMPOTENCY_IN_PROGRESS,
      'Your order is already being placed. Please wait a moment.',
      { retryAfterSeconds: 2 },
    );
  }

  /** In the order transaction: the key now points at the order. */
  async complete(
    tx: Prisma.TransactionClient,
    claim: IdempotencyClaim,
    orderId: string,
  ): Promise<void> {
    const updated = await tx.$executeRaw`
      UPDATE idempotency_keys SET status = 'completed', order_id = ${orderId}::uuid,
        locked_until = NULL
      WHERE id = ${claim.id}::uuid AND status = 'in_progress'
        AND locked_until = ${claim.lockedUntil}`;
    // Our claim was taken over (we were slower than the lock): roll the order back.
    if (updated !== 1) {
      throw new AppException(
        409,
        ErrorCode.IDEMPOTENCY_IN_PROGRESS,
        'Your order is already being placed. Please wait a moment.',
        { retryAfterSeconds: 2 },
      );
    }
  }

  /** The request failed before an order existed: the same key may be used again. */
  async release(claim: IdempotencyClaim): Promise<void> {
    // Only our own claim: after a takeover the row belongs to the newer request.
    await this.prisma.$executeRaw`
      DELETE FROM idempotency_keys
      WHERE id = ${claim.id}::uuid AND status = 'in_progress'
        AND locked_until = ${claim.lockedUntil}`;
  }

  /** Sweep: forget keys past their 24 h lifetime. */
  async purgeExpired(): Promise<number> {
    return this.prisma
      .$executeRaw`DELETE FROM idempotency_keys WHERE expires_at < ${this.clock.now()}`;
  }
}
