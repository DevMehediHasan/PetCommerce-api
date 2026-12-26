import { Injectable } from '@nestjs/common';
import { z } from 'zod';

import { InjectEnv } from '../../../core/config/config.module.js';
import type { Env } from '../../../core/config/env.js';
import { AppException } from '../../../core/errors/app-exception.js';
import { ErrorCode } from '../../../core/errors/error-codes.js';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import { type Clock, InjectClock } from '../../../core/time/clock.js';
import { type AuditActor, AuditService } from '../../audit-log/audit.service.js';
import { slugSchema } from '../../catalog/slugs.service.js';
import { MediaService } from '../../media/media.service.js';
import { contentHtmlSchema, type ContentWriteResult } from './admin-blog.service.js';
import {
  fieldError,
  iso,
  isUniqueViolation,
  notFound,
  plain,
  position,
  type Tx,
  versionConflict,
  versionSchema,
} from './content-admin.shared.js';
import { MediaUrlRule, sanitizeContentHtml } from './html-sanitizer.js';

/* ─── Pages ─── */

export const createPageSchema = z.strictObject({
  slug: slugSchema,
  title: plain(200),
  contentHtml: contentHtmlSchema,
  seoTitle: plain(70).nullable().default(null),
  seoDescription: plain(160).nullable().default(null),
});
/** The slug never changes (storefront routes such as /about and /terms are fixed). */
export const updatePageSchema = z
  .strictObject({
    title: plain(200),
    contentHtml: contentHtmlSchema,
    seoTitle: plain(70).nullable(),
    seoDescription: plain(160).nullable(),
  })
  .partial()
  .extend({ version: versionSchema });

export interface AdminPageView {
  id: string;
  slug: string;
  title: string;
  contentHtml: string;
  status: 'draft' | 'published';
  publishedAt: string | null;
  seoTitle: string | null;
  seoDescription: string | null;
  version: number;
  updatedAt: string;
}

/* ─── FAQ ─── */

const faqFields = {
  group: plain(60),
  question: plain(300),
  /** Plain text (rendered as text, never HTML). */
  answer: plain(3000),
  position,
  isActive: z.boolean(),
};
export const createFaqSchema = z.strictObject({
  ...faqFields,
  position: position.default(0),
  isActive: z.boolean().default(true),
});
export const updateFaqSchema = z
  .strictObject(faqFields)
  .partial()
  .extend({ version: versionSchema });

export interface AdminFaqView {
  id: string;
  group: string;
  question: string;
  answer: string;
  position: number;
  isActive: boolean;
  version: number;
  updatedAt: string;
}

const emptyContent = () =>
  fieldError('contentHtml', 'Add some text or an image before publishing (nothing was left).');

/**
 * Static pages (HTML sanitized on write, same rules as blog posts) and FAQ (plain text). No
 * storefront cache tag exists for them yet (D4): the public endpoints are cached 60 s. Every
 * write: lock → version → change → audit, one transaction.
 */
@Injectable()
export class AdminPagesService {
  private readonly mediaUrls: MediaUrlRule;

  constructor(
    private readonly prisma: PrismaService,
    private readonly media: MediaService,
    private readonly audit: AuditService,
    @InjectClock() private readonly clock: Clock,
    @InjectEnv() env: Env,
  ) {
    this.mediaUrls = new MediaUrlRule(env.STORAGE_PUBLIC_URL);
  }

  /* ─── Pages ─── */

  async listPages(): Promise<AdminPageView[]> {
    const rows = await this.prisma.page.findMany({
      where: { deletedAt: null },
      orderBy: [{ slug: 'asc' }],
    });
    return rows.map(pageView);
  }

  async getPage(id: string): Promise<AdminPageView> {
    const row = await this.prisma.page.findFirst({ where: { id, deletedAt: null } });
    if (!row) throw notFound('Page');
    return pageView(row);
  }

  async createPage(
    actor: AuditActor,
    input: z.output<typeof createPageSchema>,
  ): Promise<ContentWriteResult<AdminPageView>> {
    const html = this.sanitize(input.contentHtml);
    const id = await this.write(async (tx) => {
      await this.attachBodyImages(tx, html.storageImages);
      const row = await tx.page.create({
        data: {
          slug: input.slug,
          title: input.title,
          contentHtml: html.html,
          seoTitle: input.seoTitle,
          seoDescription: input.seoDescription,
          status: 'draft',
        },
      });
      await this.audit.record(tx, actor, {
        action: 'page.created',
        entityType: 'page',
        entityId: row.id,
        after: pageAudit(row),
      });
      return row.id;
    });
    return { item: await this.getPage(id), htmlAdjusted: html.changed };
  }

  async updatePage(
    actor: AuditActor,
    id: string,
    input: z.output<typeof updatePageSchema>,
  ): Promise<ContentWriteResult<AdminPageView>> {
    const html = input.contentHtml !== undefined ? this.sanitize(input.contentHtml) : null;
    await this.write(async (tx) => {
      const current = await this.lockPage(tx, id);
      if (current.version !== input.version) throw versionConflict(current.version);
      if (html && current.status === 'published' && html.empty) throw emptyContent();
      if (html) {
        await this.attachBodyImages(tx, html.storageImages);
        const before = sanitizeContentHtml(current.contentHtml, this.mediaUrls).storageImages;
        await this.media.detachUrls(
          tx,
          before.filter((url) => !html.storageImages.includes(url)),
        );
      }
      const updated = await tx.page.update({
        where: { id },
        data: {
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(html ? { contentHtml: html.html } : {}),
          ...(input.seoTitle !== undefined ? { seoTitle: input.seoTitle } : {}),
          ...(input.seoDescription !== undefined ? { seoDescription: input.seoDescription } : {}),
        },
      });
      await this.audit.record(tx, actor, {
        action: 'page.updated',
        entityType: 'page',
        entityId: id,
        before: pageAudit(current),
        after: pageAudit(updated),
      });
    });
    return { item: await this.getPage(id), htmlAdjusted: html?.changed ?? false };
  }

  async setPagePublished(
    actor: AuditActor,
    id: string,
    version: number,
    publish: boolean,
  ): Promise<AdminPageView> {
    await this.write(async (tx) => {
      const current = await this.lockPage(tx, id);
      if (current.version !== version) throw versionConflict(current.version);
      const target = publish ? 'published' : 'draft';
      if (current.status === target) return;
      if (publish && sanitizeContentHtml(current.contentHtml, this.mediaUrls).empty) {
        throw emptyContent();
      }
      const updated = await tx.page.update({
        where: { id },
        data: {
          status: target,
          ...(publish ? { publishedAt: current.publishedAt ?? this.clock.now() } : {}),
        },
      });
      await this.audit.record(tx, actor, {
        action: publish ? 'page.published' : 'page.unpublished',
        entityType: 'page',
        entityId: id,
        before: { status: current.status, publishedAt: current.publishedAt },
        after: { status: updated.status, publishedAt: updated.publishedAt },
      });
    });
    return this.getPage(id);
  }

  async removePage(actor: AuditActor, id: string, version: number): Promise<void> {
    await this.write(async (tx) => {
      const current = await this.lockPage(tx, id);
      if (current.version !== version) throw versionConflict(current.version);
      await tx.page.update({ where: { id }, data: { deletedAt: this.clock.now() } });
      await this.media.detachUrls(
        tx,
        sanitizeContentHtml(current.contentHtml, this.mediaUrls).storageImages,
      );
      await this.audit.record(tx, actor, {
        action: 'page.deleted',
        entityType: 'page',
        entityId: id,
        before: pageAudit(current),
      });
    });
  }

  /* ─── FAQ ─── */

  async listFaqs(): Promise<AdminFaqView[]> {
    const rows = await this.prisma.faq.findMany({
      where: { deletedAt: null },
      orderBy: [{ group: 'asc' }, { position: 'asc' }, { id: 'asc' }],
    });
    return rows.map(faqView);
  }

  async getFaq(id: string): Promise<AdminFaqView> {
    const row = await this.prisma.faq.findFirst({ where: { id, deletedAt: null } });
    if (!row) throw notFound('FAQ');
    return faqView(row);
  }

  async createFaq(actor: AuditActor, input: z.output<typeof createFaqSchema>) {
    const id = await this.write(async (tx) => {
      const row = await tx.faq.create({ data: input });
      await this.audit.record(tx, actor, {
        action: 'faq.created',
        entityType: 'faq',
        entityId: row.id,
        after: { ...faqView(row) },
      });
      return row.id;
    });
    return this.getFaq(id);
  }

  async updateFaq(actor: AuditActor, id: string, input: z.output<typeof updateFaqSchema>) {
    await this.write(async (tx) => {
      const current = await this.lockFaq(tx, id);
      if (current.version !== input.version) throw versionConflict(current.version);
      const { version: _version, ...changes } = input;
      const updated = await tx.faq.update({ where: { id }, data: changes });
      await this.audit.record(tx, actor, {
        action: 'faq.updated',
        entityType: 'faq',
        entityId: id,
        before: { ...faqView(current) },
        after: { ...faqView(updated) },
      });
    });
    return this.getFaq(id);
  }

  async removeFaq(actor: AuditActor, id: string, version: number): Promise<void> {
    await this.write(async (tx) => {
      const current = await this.lockFaq(tx, id);
      if (current.version !== version) throw versionConflict(current.version);
      await tx.faq.update({ where: { id }, data: { deletedAt: this.clock.now() } });
      await this.audit.record(tx, actor, {
        action: 'faq.deleted',
        entityType: 'faq',
        entityId: id,
        before: { ...faqView(current) },
      });
    });
  }

  /* ─── Helpers ─── */

  private sanitize(input: string) {
    const result = sanitizeContentHtml(input, this.mediaUrls);
    if (result.rejectedImages.length) {
      throw fieldError(
        'contentHtml',
        'Images must be uploaded to the store first (or be a site path starting with "/"): ' +
          result.rejectedImages.slice(0, 3).join(', '),
      );
    }
    return result;
  }

  private async attachBodyImages(tx: Tx, urls: string[]): Promise<void> {
    const missing = await this.media.attachUrls(tx, urls);
    if (missing.length) {
      throw fieldError(
        'contentHtml',
        `These images are not uploads of this store: ${missing.slice(0, 3).join(', ')}`,
      );
    }
  }

  private async lockPage(tx: Tx, id: string) {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM pages WHERE id = ${id}::uuid AND deleted_at IS NULL FOR UPDATE`;
    if (!locked.length) throw notFound('Page');
    return tx.page.findUniqueOrThrow({ where: { id } });
  }

  private async lockFaq(tx: Tx, id: string) {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM faqs WHERE id = ${id}::uuid AND deleted_at IS NULL FOR UPDATE`;
    if (!locked.length) throw notFound('FAQ');
    return tx.faq.findUniqueOrThrow({ where: { id } });
  }

  private async write<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      return await this.prisma.$transaction(fn, { timeout: 30_000 });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AppException(409, ErrorCode.SLUG_TAKEN, 'This slug is already in use.');
      }
      throw error;
    }
  }
}

function pageView(row: {
  id: string;
  slug: string;
  title: string;
  contentHtml: string;
  status: 'draft' | 'published';
  publishedAt: Date | null;
  seoTitle: string | null;
  seoDescription: string | null;
  version: number;
  updatedAt: Date;
}): AdminPageView {
  return {
    id: row.id,
    slug: row.slug,
    title: row.title,
    contentHtml: row.contentHtml,
    status: row.status,
    publishedAt: iso(row.publishedAt),
    seoTitle: row.seoTitle,
    seoDescription: row.seoDescription,
    version: row.version,
    updatedAt: row.updatedAt.toISOString(),
  };
}

function pageAudit(row: {
  slug: string;
  title: string;
  contentHtml: string;
  status: string;
  version: number;
}): Record<string, unknown> {
  return {
    slug: row.slug,
    title: row.title,
    status: row.status,
    contentLength: row.contentHtml.length,
    version: row.version,
  };
}

function faqView(row: {
  id: string;
  group: string;
  question: string;
  answer: string;
  position: number;
  isActive: boolean;
  version: number;
  updatedAt: Date;
}): AdminFaqView {
  return {
    id: row.id,
    group: row.group,
    question: row.question,
    answer: row.answer,
    position: row.position,
    isActive: row.isActive,
    version: row.version,
    updatedAt: row.updatedAt.toISOString(),
  };
}
