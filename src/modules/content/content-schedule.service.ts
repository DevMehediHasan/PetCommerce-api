import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';

import { PrismaService } from '../../core/prisma/prisma.service.js';
import { JobHeartbeat } from '../../core/queue/job-heartbeat.js';
import { QueueService } from '../../core/queue/queue.service.js';
import { type Clock, InjectClock } from '../../core/time/clock.js';
import { cacheTags } from '../revalidation/cache-tags.js';
import { enqueueRevalidation } from '../revalidation/revalidation-outbox.js';
import { RevalidationService } from '../revalidation/revalidation.service.js';

export const CONTENT_QUEUE = 'content';
export const CONTENT_SCHEDULE_JOB = 'content-schedule';
export const CONTENT_SCHEDULE_EVERY_MS = 60_000;

export interface ScheduleRun {
  from: Date;
  to: Date;
  banners: number;
  flashSales: number;
  tags: string[];
}

/**
 * Storefront pages cache banners and the flash sale; nothing writes when a schedule starts or
 * ends, so this job revalidates when one passes. Each moment is handled exactly once: the run
 * locks its cursor row (job_cursors), looks at (cursor, now], writes the outbox row and moves the
 * cursor in ONE transaction. A server that was down for hours catches up on its next run (the
 * window is simply longer); a second worker running at the same time waits for the lock and
 * then finds an empty window.
 */
@Injectable()
export class ContentScheduleService implements OnModuleInit {
  private readonly logger = new Logger(ContentScheduleService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: QueueService,
    private readonly heartbeat: JobHeartbeat,
    private readonly revalidation: RevalidationService,
    @InjectClock() private readonly clock: Clock,
  ) {}

  async onModuleInit(): Promise<void> {
    this.queue.process(
      CONTENT_QUEUE,
      async () => {
        await this.run();
      },
      1,
    );
    await this.queue.repeat(
      CONTENT_QUEUE,
      CONTENT_SCHEDULE_JOB,
      CONTENT_SCHEDULE_EVERY_MS,
      'schedule',
    );
  }

  async run(): Promise<ScheduleRun | null> {
    const now = this.clock.now();
    const result = await this.prisma.$transaction(async (tx) => {
      // First run ever: start from now (nothing before the job existed is replayed).
      await tx.$executeRaw`
        INSERT INTO job_cursors (name, position, updated_at)
        VALUES (${CONTENT_SCHEDULE_JOB}, ${now}, ${now})
        ON CONFLICT (name) DO NOTHING`;
      const [cursor] = await tx.$queryRaw<Array<{ position: Date }>>`
        SELECT position FROM job_cursors WHERE name = ${CONTENT_SCHEDULE_JOB} FOR UPDATE`;
      const from = cursor!.position;
      if (now <= from) return null;
      const [counts] = await tx.$queryRaw<Array<{ banners: number; flash_sales: number }>>`
        SELECT
          (SELECT count(*)::int FROM banners
           WHERE deleted_at IS NULL AND is_active
             AND ((starts_at > ${from} AND starts_at <= ${now})
               OR (ends_at > ${from} AND ends_at <= ${now}))) AS banners,
          (SELECT count(*)::int FROM flash_sales
           WHERE deleted_at IS NULL AND is_active
             AND ((starts_at > ${from} AND starts_at <= ${now})
               OR (ends_at > ${from} AND ends_at <= ${now}))) AS flash_sales`;
      const banners = counts?.banners ?? 0;
      const flashSales = counts?.flash_sales ?? 0;
      const tags: string[] = [];
      if (banners || flashSales) tags.push(cacheTags.content);
      // Product cards and pages show the sale badge.
      if (flashSales) tags.push(cacheTags.products);
      await enqueueRevalidation(tx, tags);
      await tx.$executeRaw`
        UPDATE job_cursors SET position = ${now}, updated_at = ${now}
        WHERE name = ${CONTENT_SCHEDULE_JOB}`;
      return { from, to: now, banners, flashSales, tags };
    });
    if (result?.tags.length) {
      this.logger.log(
        `Schedule passed: ${result.banners} banner(s), ${result.flashSales} flash sale(s)`,
      );
      await this.revalidation.kick();
    }
    await this.heartbeat.record(CONTENT_SCHEDULE_JOB, this.clock.now());
    return result;
  }
}
