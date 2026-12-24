import { Body, Controller, Get, HttpCode, Post, Req } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';

import { PrismaService } from '../../core/prisma/prisma.service.js';
import { CurrentAdmin, RequirePermission } from '../admin/admin-access.js';
import { AdminSessionService, type AdminPrincipal } from '../admin/admin-session.service.js';
import { AuditService } from '../audit-log/audit.service.js';
import { cacheTags, isValidCacheTag } from './cache-tags.js';
import { enqueueRevalidation } from './revalidation-outbox.js';
import { RevalidationService } from './revalidation.service.js';

/** Everything list-like: what a full manual refresh sends when no tags are given. */
const ALL_LIST_TAGS = [
  cacheTags.products,
  cacheTags.categories,
  cacheTags.brands,
  cacheTags.content,
  cacheTags.blog,
];

const bodySchema = z.object({
  tags: z
    .array(
      z
        .string()
        .refine(isValidCacheTag, { error: 'Not a valid cache tag (e.g. "products", "product:x")' }),
    )
    .max(64)
    .optional(),
});

@Controller('admin/revalidate')
export class RevalidateController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly revalidation: RevalidationService,
    private readonly sessions: AdminSessionService,
    private readonly audit: AuditService,
  ) {}

  /** Queue state: pending / retrying / dead counts, last success, latest failing rows. */
  @Get()
  @RequirePermission('cache.revalidate')
  status() {
    return this.revalidation.status();
  }

  /**
   * After fixing REVALIDATE_URL / REVALIDATE_SECRET: every dead row (refused by the frontend)
   * becomes pending again and is sent by the next run.
   */
  @Post('dead/requeue')
  @HttpCode(200)
  @RequirePermission('cache.revalidate')
  async requeueDead(
    @CurrentAdmin() admin: AdminPrincipal,
    @Req() request: Request,
  ): Promise<{ requeued: number }> {
    const requeued = await this.prisma.$transaction(async (tx) => {
      const count = await this.revalidation.requeueDead(tx);
      await this.audit.record(tx, this.sessions.actor(request, admin.adminId), {
        action: 'cache.dead_requeued',
        entityType: 'cache',
        after: { requeued: count },
      });
      return count;
    });
    await this.revalidation.kick();
    return { requeued };
  }

  /** Queues a storefront refresh by hand (the normal path is automatic, after each change). */
  @Post()
  @HttpCode(202)
  @RequirePermission('cache.revalidate')
  async revalidate(
    @CurrentAdmin() admin: AdminPrincipal,
    @Body({ schema: bodySchema }) body: z.output<typeof bodySchema>,
    @Req() request: Request,
  ): Promise<{ queued: string[] }> {
    const tags = body.tags?.length ? body.tags : ALL_LIST_TAGS;
    const queued = await this.prisma.$transaction(async (tx) => {
      const unique = await enqueueRevalidation(tx, tags);
      await this.audit.record(tx, this.sessions.actor(request, admin.adminId), {
        action: 'cache.revalidate_requested',
        entityType: 'cache',
        after: { tags: unique },
      });
      return unique;
    });
    await this.revalidation.kick();
    return { queued };
  }
}
