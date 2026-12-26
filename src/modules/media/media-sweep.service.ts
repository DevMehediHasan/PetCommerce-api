import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';

import { PrismaService } from '../../core/prisma/prisma.service.js';
import { JobHeartbeat } from '../../core/queue/job-heartbeat.js';
import { QueueService } from '../../core/queue/queue.service.js';
import { StorageService } from '../../core/storage/storage.service.js';
import { type Clock, InjectClock } from '../../core/time/clock.js';
import { Prisma } from '../../generated/prisma/client.js';

export const MEDIA_QUEUE = 'media';
export const MEDIA_SWEEP_JOB = 'media-sweep';

export const MEDIA_SWEEP_RULES = {
  everyMs: 60 * 60_000,
  /** An upload nothing ever used. */
  orphanAfterMs: 24 * 3600_000,
  /** After an entity stopped using it: cached storefront pages may still show it. */
  detachedGraceMs: 7 * 24 * 3600_000,
  batch: 100,
} as const;

/** Admin-uploaded public images. Customer uploads (avatar, pet photo, review) are not swept. */
const SWEPT_PURPOSES = ['product', 'category', 'brand', 'banner', 'blog', 'page'];

/**
 * True when any row anywhere still shows the image (note a): catalog rows, gallery, variant
 * images, ORDER ITEM SNAPSHOTS (old orders keep their image forever), banners (desktop and
 * mobile), blog (cover, avatar, inline HTML) and pages, customer images and review images.
 * Soft-deleted rows count too. A new place that stores image URLs must be added here: the unit
 * test `media-sweep.spec.ts` fails for every ImageAsset or *_html column this list misses.
 */
export const referenced = Prisma.sql`(
  EXISTS (SELECT 1 FROM product_images x WHERE x.media_id = m.id OR x.url = m.url)
  OR EXISTS (SELECT 1 FROM product_variants x WHERE x.image->>'url' = m.url)
  OR EXISTS (SELECT 1 FROM categories x WHERE x.image->>'url' = m.url)
  OR EXISTS (SELECT 1 FROM brands x WHERE x.logo->>'url' = m.url)
  OR EXISTS (SELECT 1 FROM order_items x WHERE x.image->>'url' = m.url)
  OR EXISTS (SELECT 1 FROM banners x
             WHERE x.image->>'url' = m.url OR x.mobile_image->>'url' = m.url)
  OR EXISTS (SELECT 1 FROM blog_posts x
             WHERE x.cover->>'url' = m.url OR x.author_avatar->>'url' = m.url
                OR strpos(x.content_html, m.url) > 0)
  OR EXISTS (SELECT 1 FROM pages x WHERE strpos(x.content_html, m.url) > 0)
  OR EXISTS (SELECT 1 FROM users x WHERE x.avatar->>'url' = m.url)
  OR EXISTS (SELECT 1 FROM pets x WHERE x.photo->>'url' = m.url)
  OR EXISTS (SELECT 1 FROM reviews x
             WHERE x.images @> jsonb_build_array(jsonb_build_object('url', m.url)))
)`;

/**
 * Deletes admin images nothing uses: never-attached uploads after 24 h, detached ones after
 * 7 days. Per image: lock the media row (an attach in progress holds it until its commit),
 * then re-check in a NEW statement (sees every reference committed meanwhile), delete the row,
 * commit, and only then delete the object. An attach after that finds no row → 422.
 */
@Injectable()
export class MediaSweepService implements OnModuleInit {
  private readonly logger = new Logger(MediaSweepService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly queue: QueueService,
    private readonly heartbeat: JobHeartbeat,
    @InjectClock() private readonly clock: Clock,
  ) {}

  async onModuleInit(): Promise<void> {
    this.queue.process(
      MEDIA_QUEUE,
      async () => {
        await this.sweep();
      },
      1,
    );
    await this.queue.repeat(MEDIA_QUEUE, MEDIA_SWEEP_JOB, MEDIA_SWEEP_RULES.everyMs, 'sweep');
  }

  private eligible(now: Date): Prisma.Sql {
    const orphanBefore = new Date(now.getTime() - MEDIA_SWEEP_RULES.orphanAfterMs);
    const detachedBefore = new Date(now.getTime() - MEDIA_SWEEP_RULES.detachedGraceMs);
    return Prisma.sql`
      m.purpose::text = ANY(${SWEPT_PURPOSES}::text[])
      AND ((m.detached_at IS NULL AND m.created_at < ${orphanBefore})
           OR m.detached_at < ${detachedBefore})
      AND NOT ${referenced}`;
  }

  /** One run; returns the number of images deleted. */
  async sweep(): Promise<number> {
    const now = this.clock.now();
    const candidates = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT m.id FROM media m WHERE ${this.eligible(now)}
      ORDER BY m.id LIMIT ${MEDIA_SWEEP_RULES.batch}`;
    let deleted = 0;
    for (const { id } of candidates) {
      try {
        if (await this.deleteIfUnused(id, now)) deleted++;
      } catch (error) {
        this.logger.error(`Media sweep failed for ${id}: ${(error as Error).message}`);
      }
    }
    await this.heartbeat.record(MEDIA_SWEEP_JOB, this.clock.now());
    return deleted;
  }

  /** Exposed for the race test: `beforeCheck` runs while the row lock is held. */
  async deleteIfUnused(id: string, now: Date, beforeCheck?: () => Promise<void>): Promise<boolean> {
    const key = await this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM media WHERE id = ${id}::uuid FOR UPDATE`;
      if (!locked.length) return null;
      await beforeCheck?.();
      // A new statement: sees references committed while we waited for the lock.
      const rows = await tx.$queryRaw<Array<{ storage_key: string }>>`
        DELETE FROM media m WHERE m.id = ${id}::uuid AND ${this.eligible(now)}
        RETURNING m.storage_key`;
      return rows[0]?.storage_key ?? null;
    });
    if (!key) return false;
    await this.storage.delete(key).catch((error: unknown) => {
      // The row is gone; the object is unreachable by the app (leak only, logged).
      this.logger.warn(`Deleting object ${key} failed: ${(error as Error).message}`);
    });
    return true;
  }
}
