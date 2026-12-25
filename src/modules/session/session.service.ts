import { Injectable, Logger } from '@nestjs/common';
import type { Request, Response } from 'express';
import type { Redis } from 'ioredis';

import type { User } from '../../contract/types/index.js';
import { InjectEnv } from '../../core/config/config.module.js';
import type { Env } from '../../core/config/env.js';
import { clientIp } from '../../core/http/client-ip.js';
import { baseCookieOptions, COOKIE } from '../../core/http/cookies.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { InjectRedis } from '../../core/redis/redis.module.js';
import { pepperedHash, randomToken, sha256Hex } from '../../core/security/hashing.js';
import { type Clock, InjectClock } from '../../core/time/clock.js';
import { toUser } from '../customers/customer-user.js';

const DAY_MS = 86_400_000;

export const SESSION_RULES = {
  /** Idle lifetime: a session unused this long expires. */
  idleMs: 7 * DAY_MS,
  /** Absolute lifetime from login, however active. */
  absoluteMs: 30 * DAY_MS,
  /** Extend (and re-send the cookie) once less than this is left. */
  extendBelowMs: 3.5 * DAY_MS,
  cacheSeconds: 60,
  /** last_seen_at is written at most this often. */
  touchEveryMs: 5 * 60_000,
} as const;

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const cacheKey = (tokenHash: string) => `sess:c:${tokenHash}`;
/** Set while a user's sessions are being revoked (block): cached lookups of them are refused. */
const fenceKey = (userId: string) => `sess:u-revoked:${userId}`;
/** Longer than cacheSeconds, so a lookup that read Postgres before the block cannot cache it. */
const FENCE_SECONDS = 180;
/**
 * Cache values are `<userId>|<json>`. Reading refuses an entry whose user is fenced; writing
 * refuses while the fence stands: one round trip each, no stale "active" snapshot survives a
 * block (the DB path checks users.status).
 */
const READ_CACHE = `
local v = redis.call('GET', KEYS[1])
if not v then return false end
local uid = string.match(v, '^([^|]+)|')
if not uid then return false end
if redis.call('EXISTS', ARGV[1] .. uid) == 1 then return false end
return string.sub(v, string.len(uid) + 2)`;
const WRITE_CACHE = `
if redis.call('EXISTS', KEYS[2]) == 1 then return 0 end
redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2])
return 1`;

export interface CustomerSession {
  sessionId: string;
  user: User;
  expiresAt: Date;
  /** The expiry moved forward: the cookie must be sent again. */
  extended: boolean;
}

interface CachedSession {
  sessionId: string;
  user: User;
  expiresAt: number;
}

/**
 * Customer sessions: an opaque random token in the httpOnly `ps_session` cookie; Postgres
 * (customer_sessions, sha256 of the token) is the source of truth, Redis caches a lookup for
 * 60 s. When Redis is down every lookup reads Postgres, so logged-in customers stay logged in.
 * Revoking deletes the cache entry at once.
 */
@Injectable()
export class SessionService {
  private readonly logger = new Logger(SessionService.name);

  constructor(
    private readonly prisma: PrismaService,
    @InjectRedis() private readonly redis: Redis,
    @InjectEnv() private readonly env: Env,
    @InjectClock() private readonly clock: Clock,
  ) {}

  readToken(request: Request): string | undefined {
    const value = (request.cookies as Record<string, unknown> | undefined)?.[
      COOKIE.customerSession
    ];
    return typeof value === 'string' && TOKEN_PATTERN.test(value) ? value : undefined;
  }

  hasCookie(request: Request): boolean {
    return (
      (request.cookies as Record<string, unknown> | undefined)?.[COOKIE.customerSession] !==
      undefined
    );
  }

  /** Starts a session (always a NEW token: no session fixation). */
  async create(userId: string, request: Request): Promise<{ token: string; expiresAt: Date }> {
    const token = randomToken(32);
    const now = this.clock.now();
    const expiresAt = new Date(now.getTime() + SESSION_RULES.idleMs);
    await this.prisma.customerSession.create({
      data: {
        userId,
        tokenHash: sha256Hex(token),
        expiresAt,
        createdAt: now,
        lastSeenAt: now,
        ipHash: pepperedHash(this.env.HASH_PEPPER, clientIp(request, this.env.TRUST_CLOUDFLARE)),
        userAgent: request.headers['user-agent']?.slice(0, 255) ?? null,
      },
    });
    return { token, expiresAt };
  }

  async lookup(token: string): Promise<CustomerSession | null> {
    const tokenHash = sha256Hex(token);
    const now = this.clock.now().getTime();

    const cached = await this.readCache(tokenHash);
    if (cached && cached.expiresAt - now > SESSION_RULES.extendBelowMs) {
      return { ...cached, expiresAt: new Date(cached.expiresAt), extended: false };
    }

    const row = await this.prisma.customerSession.findUnique({
      where: { tokenHash },
      include: { user: true },
    });
    if (!row || row.revokedAt || row.expiresAt.getTime() <= now || row.user.status !== 'active') {
      return null;
    }

    let expiresAt = row.expiresAt.getTime();
    let extended = false;
    const data: { expiresAt?: Date; lastSeenAt?: Date } = {};
    if (expiresAt - now < SESSION_RULES.extendBelowMs) {
      const next = Math.min(
        now + SESSION_RULES.idleMs,
        row.createdAt.getTime() + SESSION_RULES.absoluteMs,
      );
      if (next > expiresAt) {
        expiresAt = next;
        extended = true;
        data.expiresAt = new Date(next);
      }
    }
    if (extended || now - row.lastSeenAt.getTime() > SESSION_RULES.touchEveryMs) {
      data.lastSeenAt = new Date(now);
    }
    if (Object.keys(data).length) {
      await this.prisma.customerSession.update({ where: { id: row.id }, data });
    }

    const session: CachedSession = { sessionId: row.id, user: toUser(row.user), expiresAt };
    await this.writeCache(tokenHash, session);
    return { ...session, expiresAt: new Date(expiresAt), extended };
  }

  async revokeToken(token: string): Promise<void> {
    const tokenHash = sha256Hex(token);
    await this.prisma.customerSession.updateMany({
      where: { tokenHash, revokedAt: null },
      data: { revokedAt: this.clock.now() },
    });
    await this.dropCache([tokenHash]);
  }

  /** Signs the user out everywhere else (password set/changed, phone changed). */
  async revokeOthers(userId: string, keepSessionId: string): Promise<void> {
    const sessions = await this.prisma.customerSession.findMany({
      where: { userId, revokedAt: null, id: { not: keepSessionId } },
      select: { tokenHash: true },
    });
    await this.prisma.customerSession.updateMany({
      where: { userId, revokedAt: null, id: { not: keepSessionId } },
      data: { revokedAt: this.clock.now() },
    });
    await this.dropCache(sessions.map((s) => s.tokenHash));
  }

  /**
   * Before a block commits: cached lookups of the user stop at once (Redis down: the DB path
   * still checks users.status, so the block holds anyway once committed).
   */
  async fenceUser(userId: string): Promise<void> {
    try {
      await this.redis.set(fenceKey(userId), '1', 'EX', FENCE_SECONDS);
    } catch (error) {
      this.logger.warn(`Session fence not set: ${(error as Error).message}`);
    }
  }

  /** Inside the block transaction: every live session of the user ends. Returns their hashes. */
  async revokeAllInTx(
    tx: Pick<PrismaService, 'customerSession'>,
    userId: string,
  ): Promise<string[]> {
    const sessions = await tx.customerSession.findMany({
      where: { userId, revokedAt: null },
      select: { tokenHash: true },
    });
    await tx.customerSession.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: this.clock.now() },
    });
    return sessions.map((s) => s.tokenHash);
  }

  /** After the block commits. */
  async dropCached(tokenHashes: string[]): Promise<void> {
    await this.dropCache(tokenHashes);
  }

  /** The user changed: cached snapshots of all their sessions are dropped. */
  async refreshUser(userId: string): Promise<void> {
    const sessions = await this.prisma.customerSession.findMany({
      where: { userId, revokedAt: null },
      select: { tokenHash: true },
    });
    await this.dropCache(sessions.map((s) => s.tokenHash));
  }

  setCookie(response: Response, token: string, expiresAt: Date): void {
    response.cookie(COOKIE.customerSession, token, {
      ...baseCookieOptions(this.env.COOKIE_SECURE),
      httpOnly: true,
      maxAge: Math.max(0, expiresAt.getTime() - this.clock.now().getTime()),
    });
  }

  clearCookie(response: Response): void {
    response.clearCookie(COOKIE.customerSession, {
      ...baseCookieOptions(this.env.COOKIE_SECURE),
      httpOnly: true,
    });
  }

  private async readCache(tokenHash: string): Promise<CachedSession | null> {
    try {
      const raw = (await this.redis.eval(READ_CACHE, 1, cacheKey(tokenHash), 'sess:u-revoked:')) as
        string | null;
      return raw ? (JSON.parse(raw) as CachedSession) : null;
    } catch (error) {
      this.logger.warn(`Session cache unavailable, reading Postgres: ${(error as Error).message}`);
      return null;
    }
  }

  private async writeCache(tokenHash: string, session: CachedSession): Promise<void> {
    try {
      await this.redis.eval(
        WRITE_CACHE,
        2,
        cacheKey(tokenHash),
        fenceKey(session.user.id),
        `${session.user.id}|${JSON.stringify(session)}`,
        String(SESSION_RULES.cacheSeconds),
      );
    } catch {
      // Cache only: Postgres stays the source of truth.
    }
  }

  private async dropCache(tokenHashes: string[]): Promise<void> {
    if (!tokenHashes.length) return;
    try {
      await this.redis.del(...tokenHashes.map(cacheKey));
    } catch (error) {
      // Entries expire within cacheSeconds on their own.
      this.logger.warn(`Session cache not cleared: ${(error as Error).message}`);
    }
  }
}
