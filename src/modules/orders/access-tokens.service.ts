import { Injectable } from '@nestjs/common';

import { randomToken, sha256Hex } from '../../core/security/hashing.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { type Clock, InjectClock } from '../../core/time/clock.js';
import type { Prisma } from '../../generated/prisma/client.js';

/** A link works for 30 days after it was last used (sliding, approved). */
export const ACCESS_TOKEN_IDLE_DAYS = 30;
const DAY_MS = 86_400_000;

/**
 * Order access tokens (guest confirmation / payment result pages). 32 random bytes, only the
 * sha256 is stored. Several per order: replays and payment redirects mint new ones, old ones
 * keep working until idle for 30 days.
 */
@Injectable()
export class AccessTokensService {
  constructor(
    private readonly prisma: PrismaService,
    @InjectClock() private readonly clock: Clock,
  ) {}

  async mint(db: Prisma.TransactionClient, orderId: string): Promise<string> {
    const token = randomToken(32);
    await db.orderAccessToken.create({
      data: { orderId, tokenHash: sha256Hex(token), createdAt: this.clock.now() },
    });
    return token;
  }

  /** The order id for a valid token (and marks it used), else null. */
  async resolve(token: unknown): Promise<string | null> {
    if (typeof token !== 'string' || token.length < 20 || token.length > 200) return null;
    const now = this.clock.now();
    const cutoff = new Date(now.getTime() - ACCESS_TOKEN_IDLE_DAYS * DAY_MS);
    const row = await this.prisma.orderAccessToken.findUnique({
      where: { tokenHash: sha256Hex(token) },
    });
    if (!row || (row.lastUsedAt ?? row.createdAt) < cutoff) return null;
    await this.prisma.orderAccessToken.update({ where: { id: row.id }, data: { lastUsedAt: now } });
    return row.orderId;
  }
}
