import { Injectable } from '@nestjs/common';
import { z } from 'zod';

import { imageAsset } from '../../../contract/mappers.js';
import type { ImageAsset } from '../../../contract/types/index.js';
import { AppException } from '../../../core/errors/app-exception.js';
import { ErrorCode } from '../../../core/errors/error-codes.js';
import { lockKey } from '../../../core/prisma/locks.js';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import { type Clock, InjectClock } from '../../../core/time/clock.js';
import { Prisma } from '../../../generated/prisma/client.js';
import { type AuditActor, AuditService } from '../../audit-log/audit.service.js';
import { MediaService, type StoredImage } from '../../media/media.service.js';
import { cacheTags } from '../../revalidation/cache-tags.js';
import { enqueueRevalidation } from '../../revalidation/revalidation-outbox.js';
import { RevalidationService } from '../../revalidation/revalidation.service.js';
import {
  dateTime,
  fieldError,
  imageInputSchema,
  iso,
  linkSchema,
  notFound,
  plain,
  position,
  type Tx,
  versionConflict,
  versionSchema,
} from './content-admin.shared.js';

/* ─── Banners ─── */

const bannerFields = {
  title: plain(120),
  subtitle: plain(200).nullable(),
  image: imageInputSchema,
  mobileImage: imageInputSchema.nullable(),
  href: linkSchema,
  ctaLabel: plain(40).nullable(),
  placement: z.enum(['home_hero', 'home_promo']),
  position,
  startsAt: dateTime.nullable(),
  endsAt: dateTime.nullable(),
  isActive: z.boolean(),
};
export const createBannerSchema = z.strictObject({
  ...bannerFields,
  subtitle: bannerFields.subtitle.default(null),
  mobileImage: bannerFields.mobileImage.default(null),
  ctaLabel: bannerFields.ctaLabel.default(null),
  position: position.default(0),
  startsAt: bannerFields.startsAt.default(null),
  endsAt: bannerFields.endsAt.default(null),
  isActive: z.boolean().default(true),
});
export const updateBannerSchema = z
  .strictObject(bannerFields)
  .partial()
  .extend({ version: versionSchema });

export interface AdminBannerView {
  id: string;
  title: string;
  subtitle: string | null;
  image: ImageAsset | null;
  mobileImage: ImageAsset | null;
  href: string;
  ctaLabel: string | null;
  placement: string;
  position: number;
  startsAt: string | null;
  endsAt: string | null;
  isActive: boolean;
  /** live = active and inside its window now. */
  state: 'live' | 'scheduled' | 'ended' | 'inactive';
  version: number;
  createdAt: string;
  updatedAt: string;
}

type BannerRow = Prisma.BannerGetPayload<object>;

/* ─── Flash sales ─── */

export const FLASH_SALE_MAX_PRODUCTS = 50;

const productIds = z
  .array(z.uuid())
  .max(FLASH_SALE_MAX_PRODUCTS, `At most ${FLASH_SALE_MAX_PRODUCTS} products`)
  .refine((ids) => new Set(ids).size === ids.length, 'Each product once');
const saleFields = {
  title: plain(120),
  startsAt: dateTime,
  endsAt: dateTime,
  isActive: z.boolean(),
  productIds,
};
export const createFlashSaleSchema = z.strictObject({
  ...saleFields,
  isActive: z.boolean().default(true),
});
export const updateFlashSaleSchema = z
  .strictObject(saleFields)
  .partial()
  .extend({ version: versionSchema });

export interface AdminFlashSaleView {
  id: string;
  title: string;
  startsAt: string;
  endsAt: string;
  isActive: boolean;
  state: 'live' | 'scheduled' | 'ended' | 'inactive';
  products: Array<{ id: string; name: string; slug: string; live: boolean }>;
  version: number;
  createdAt: string;
  updatedAt: string;
}

const saleInclude = {
  products: {
    orderBy: [{ position: 'asc' }, { productId: 'asc' }],
    include: {
      product: { select: { id: true, name: true, slug: true, status: true, deletedAt: true } },
    },
  },
} as const satisfies Prisma.FlashSaleInclude;
type SaleRow = Prisma.FlashSaleGetPayload<{ include: typeof saleInclude }>;

const overlap = (conflictingId: string) =>
  new AppException(
    409,
    ErrorCode.FLASH_SALE_OVERLAP,
    'Another active flash sale runs during this time. Change the dates or deactivate the other sale.',
    { conflictingId },
  );

function windowState(
  now: Date,
  isActive: boolean,
  startsAt: Date | null,
  endsAt: Date | null,
): 'live' | 'scheduled' | 'ended' | 'inactive' {
  if (!isActive) return 'inactive';
  if (startsAt && startsAt > now) return 'scheduled';
  if (endsAt && endsAt <= now) return 'ended';
  return 'live';
}

/**
 * Banners and flash sales. Every write: row lock → version → change → outbox (`content`; flash
 * sales also `products`) → audit, one transaction. Schedules (start/end) are revalidated by the
 * content-schedule job when they pass. Flash sale windows never overlap: writers serialize on
 * the `flash_sales` advisory lock and check, and an exclusion constraint backs it up.
 */
@Injectable()
export class AdminMerchService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly media: MediaService,
    private readonly audit: AuditService,
    private readonly revalidation: RevalidationService,
    @InjectClock() private readonly clock: Clock,
  ) {}

  /* ─── Banners ─── */

  async listBanners(placement?: 'home_hero' | 'home_promo'): Promise<AdminBannerView[]> {
    const rows = await this.prisma.banner.findMany({
      where: { deletedAt: null, ...(placement ? { placement } : {}) },
      orderBy: [{ placement: 'asc' }, { position: 'asc' }, { id: 'asc' }],
    });
    return rows.map((row) => this.bannerView(row));
  }

  async getBanner(id: string): Promise<AdminBannerView> {
    const row = await this.prisma.banner.findFirst({ where: { id, deletedAt: null } });
    if (!row) throw notFound('Banner');
    return this.bannerView(row);
  }

  async createBanner(actor: AuditActor, input: z.output<typeof createBannerSchema>) {
    checkWindow(input.startsAt, input.endsAt);
    const id = await this.write(async (tx) => {
      const image = await this.media.attach(tx, input.image, ['banner']);
      const mobileImage = input.mobileImage
        ? await this.media.attach(tx, input.mobileImage, ['banner'])
        : null;
      const row = await tx.banner.create({
        data: {
          title: input.title,
          subtitle: input.subtitle,
          image,
          mobileImage: mobileImage ?? Prisma.DbNull,
          href: input.href,
          ctaLabel: input.ctaLabel,
          placement: input.placement,
          position: input.position,
          startsAt: input.startsAt,
          endsAt: input.endsAt,
          isActive: input.isActive,
        },
      });
      await enqueueRevalidation(tx, [cacheTags.content]);
      await this.audit.record(tx, actor, {
        action: 'banner.created',
        entityType: 'banner',
        entityId: row.id,
        after: bannerAudit(row),
      });
      return row.id;
    });
    return this.getBanner(id);
  }

  async updateBanner(actor: AuditActor, id: string, input: z.output<typeof updateBannerSchema>) {
    await this.write(async (tx) => {
      const current = await this.lockBanner(tx, id);
      if (current.version !== input.version) throw versionConflict(current.version);
      checkWindow(
        input.startsAt !== undefined ? input.startsAt : current.startsAt,
        input.endsAt !== undefined ? input.endsAt : current.endsAt,
      );
      let image: StoredImage | undefined;
      if (input.image) {
        image = await this.media.attach(tx, input.image, ['banner']);
        await this.media.detach(tx, current.image, [image.mediaId]);
      }
      let mobileImage: StoredImage | null | undefined;
      if (input.mobileImage !== undefined) {
        mobileImage = input.mobileImage
          ? await this.media.attach(tx, input.mobileImage, ['banner'])
          : null;
        await this.media.detach(tx, current.mobileImage, mobileImage ? [mobileImage.mediaId] : []);
      }
      const updated = await tx.banner.update({
        where: { id },
        data: {
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.subtitle !== undefined ? { subtitle: input.subtitle } : {}),
          ...(image ? { image } : {}),
          ...(mobileImage !== undefined ? { mobileImage: mobileImage ?? Prisma.DbNull } : {}),
          ...(input.href !== undefined ? { href: input.href } : {}),
          ...(input.ctaLabel !== undefined ? { ctaLabel: input.ctaLabel } : {}),
          ...(input.placement !== undefined ? { placement: input.placement } : {}),
          ...(input.position !== undefined ? { position: input.position } : {}),
          ...(input.startsAt !== undefined ? { startsAt: input.startsAt } : {}),
          ...(input.endsAt !== undefined ? { endsAt: input.endsAt } : {}),
          ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
        },
      });
      await enqueueRevalidation(tx, [cacheTags.content]);
      await this.audit.record(tx, actor, {
        action: 'banner.updated',
        entityType: 'banner',
        entityId: id,
        before: bannerAudit(current),
        after: bannerAudit(updated),
      });
    });
    return this.getBanner(id);
  }

  async removeBanner(actor: AuditActor, id: string, version: number): Promise<void> {
    await this.write(async (tx) => {
      const current = await this.lockBanner(tx, id);
      if (current.version !== version) throw versionConflict(current.version);
      await tx.banner.update({ where: { id }, data: { deletedAt: this.clock.now() } });
      await this.media.detach(tx, current.image);
      await this.media.detach(tx, current.mobileImage);
      await enqueueRevalidation(tx, [cacheTags.content]);
      await this.audit.record(tx, actor, {
        action: 'banner.deleted',
        entityType: 'banner',
        entityId: id,
        before: bannerAudit(current),
      });
    });
  }

  /* ─── Flash sales ─── */

  async listFlashSales(): Promise<AdminFlashSaleView[]> {
    const rows = await this.prisma.flashSale.findMany({
      where: { deletedAt: null },
      include: saleInclude,
      orderBy: [{ startsAt: 'desc' }, { id: 'asc' }],
    });
    return rows.map((row) => this.saleView(row));
  }

  async getFlashSale(id: string): Promise<AdminFlashSaleView> {
    const row = await this.prisma.flashSale.findFirst({
      where: { id, deletedAt: null },
      include: saleInclude,
    });
    if (!row) throw notFound('Flash sale');
    return this.saleView(row);
  }

  async createFlashSale(actor: AuditActor, input: z.output<typeof createFlashSaleSchema>) {
    checkWindow(input.startsAt, input.endsAt);
    const id = await this.write(async (tx) => {
      await lockKey(tx, 'flash_sales');
      if (input.isActive) await this.assertNoOverlap(tx, null, input.startsAt, input.endsAt);
      await this.assertLiveProducts(tx, input.productIds, []);
      const row = await tx.flashSale.create({
        data: {
          title: input.title,
          startsAt: input.startsAt,
          endsAt: input.endsAt,
          isActive: input.isActive,
        },
      });
      await this.setProducts(tx, row.id, input.productIds);
      await enqueueRevalidation(tx, [cacheTags.content, cacheTags.products]);
      await this.audit.record(tx, actor, {
        action: 'flash_sale.created',
        entityType: 'flash_sale',
        entityId: row.id,
        after: { ...saleAudit(row), productIds: input.productIds },
      });
      return row.id;
    });
    return this.getFlashSale(id);
  }

  async updateFlashSale(
    actor: AuditActor,
    id: string,
    input: z.output<typeof updateFlashSaleSchema>,
  ) {
    await this.write(async (tx) => {
      await lockKey(tx, 'flash_sales');
      const current = await this.lockSale(tx, id);
      if (current.version !== input.version) throw versionConflict(current.version);
      const startsAt = input.startsAt ?? current.startsAt;
      const endsAt = input.endsAt ?? current.endsAt;
      const isActive = input.isActive ?? current.isActive;
      checkWindow(startsAt, endsAt);
      if (isActive) await this.assertNoOverlap(tx, id, startsAt, endsAt);
      const before = await tx.flashSaleProduct.findMany({
        where: { flashSaleId: id },
        orderBy: [{ position: 'asc' }, { productId: 'asc' }],
        select: { productId: true },
      });
      const beforeIds = before.map((p) => p.productId);
      if (input.productIds) {
        // Products already in the sale may stay even if archived meanwhile; new ones must be live.
        await this.assertLiveProducts(tx, input.productIds, beforeIds);
        await this.setProducts(tx, id, input.productIds);
      }
      const updated = await tx.flashSale.update({
        where: { id },
        data: {
          ...(input.title !== undefined ? { title: input.title } : {}),
          startsAt,
          endsAt,
          isActive,
          // A product-list-only change still bumps the version (the trigger needs an UPDATE).
          updatedAt: this.clock.now(),
        },
      });
      await enqueueRevalidation(tx, [cacheTags.content, cacheTags.products]);
      await this.audit.record(tx, actor, {
        action: 'flash_sale.updated',
        entityType: 'flash_sale',
        entityId: id,
        before: { ...saleAudit(current), productIds: beforeIds },
        after: { ...saleAudit(updated), productIds: input.productIds ?? beforeIds },
      });
    });
    return this.getFlashSale(id);
  }

  async removeFlashSale(actor: AuditActor, id: string, version: number): Promise<void> {
    await this.write(async (tx) => {
      await lockKey(tx, 'flash_sales');
      const current = await this.lockSale(tx, id);
      if (current.version !== version) throw versionConflict(current.version);
      await tx.flashSale.update({ where: { id }, data: { deletedAt: this.clock.now() } });
      await enqueueRevalidation(tx, [cacheTags.content, cacheTags.products]);
      await this.audit.record(tx, actor, {
        action: 'flash_sale.deleted',
        entityType: 'flash_sale',
        entityId: id,
        before: saleAudit(current),
      });
    });
  }

  /* ─── Helpers ─── */

  private async lockBanner(tx: Tx, id: string): Promise<BannerRow> {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM banners WHERE id = ${id}::uuid AND deleted_at IS NULL FOR UPDATE`;
    if (!locked.length) throw notFound('Banner');
    return tx.banner.findUniqueOrThrow({ where: { id } });
  }

  private async lockSale(tx: Tx, id: string) {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM flash_sales WHERE id = ${id}::uuid AND deleted_at IS NULL FOR UPDATE`;
    if (!locked.length) throw notFound('Flash sale');
    return tx.flashSale.findUniqueOrThrow({ where: { id } });
  }

  /** Under the `flash_sales` lock: no other live sale may share a moment ([start, end)). */
  private async assertNoOverlap(tx: Tx, id: string | null, startsAt: Date, endsAt: Date) {
    const other = await tx.flashSale.findFirst({
      where: {
        deletedAt: null,
        isActive: true,
        startsAt: { lt: endsAt },
        endsAt: { gt: startsAt },
        ...(id ? { id: { not: id } } : {}),
      },
      select: { id: true },
    });
    if (other) throw overlap(other.id);
  }

  private async assertLiveProducts(tx: Tx, ids: string[], allowed: string[]): Promise<void> {
    const fresh = ids.filter((pid) => !allowed.includes(pid));
    if (!fresh.length) return;
    const live = await tx.product.findMany({
      where: { id: { in: fresh }, status: 'active', deletedAt: null },
      select: { id: true },
    });
    const liveIds = new Set(live.map((p) => p.id));
    const bad = fresh.filter((pid) => !liveIds.has(pid));
    if (bad.length) {
      throw fieldError(
        'productIds',
        `Only active products can join a flash sale: ${bad.join(', ')}`,
      );
    }
  }

  private async setProducts(tx: Tx, saleId: string, ids: string[]): Promise<void> {
    await tx.flashSaleProduct.deleteMany({ where: { flashSaleId: saleId } });
    if (ids.length) {
      await tx.flashSaleProduct.createMany({
        data: ids.map((productId, index) => ({ flashSaleId: saleId, productId, position: index })),
      });
    }
  }

  private bannerView(row: BannerRow): AdminBannerView {
    return {
      id: row.id,
      title: row.title,
      subtitle: row.subtitle,
      image: imageAsset(row.image),
      mobileImage: imageAsset(row.mobileImage),
      href: row.href,
      ctaLabel: row.ctaLabel,
      placement: row.placement,
      position: row.position,
      startsAt: iso(row.startsAt),
      endsAt: iso(row.endsAt),
      isActive: row.isActive,
      state: windowState(this.clock.now(), row.isActive, row.startsAt, row.endsAt),
      version: row.version,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  private saleView(row: SaleRow): AdminFlashSaleView {
    return {
      id: row.id,
      title: row.title,
      startsAt: row.startsAt.toISOString(),
      endsAt: row.endsAt.toISOString(),
      isActive: row.isActive,
      state: windowState(this.clock.now(), row.isActive, row.startsAt, row.endsAt),
      products: row.products.map((p) => ({
        id: p.product.id,
        name: p.product.name,
        slug: p.product.slug,
        live: p.product.status === 'active' && !p.product.deletedAt,
      })),
      version: row.version,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  private async write<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    let result: T;
    try {
      result = await this.prisma.$transaction(fn, { timeout: 30_000 });
    } catch (error) {
      // The exclusion constraint (a writer that skipped the lock, e.g. a manual SQL fix).
      if (String((error as Error).message).includes('flash_sales_no_overlap')) {
        throw overlap('unknown');
      }
      throw error;
    }
    await this.revalidation.kick();
    return result;
  }
}

function checkWindow(startsAt: Date | null, endsAt: Date | null): void {
  if (startsAt && endsAt && endsAt <= startsAt) {
    throw fieldError('endsAt', 'The end must be after the start');
  }
}

function bannerAudit(row: BannerRow): Record<string, unknown> {
  return {
    title: row.title,
    subtitle: row.subtitle,
    image: imageAsset(row.image)?.url ?? null,
    mobileImage: imageAsset(row.mobileImage)?.url ?? null,
    href: row.href,
    ctaLabel: row.ctaLabel,
    placement: row.placement,
    position: row.position,
    startsAt: row.startsAt,
    endsAt: row.endsAt,
    isActive: row.isActive,
    version: row.version,
  };
}

function saleAudit(row: {
  title: string;
  startsAt: Date;
  endsAt: Date;
  isActive: boolean;
  version: number;
}): Record<string, unknown> {
  return {
    title: row.title,
    startsAt: row.startsAt,
    endsAt: row.endsAt,
    isActive: row.isActive,
    version: row.version,
  };
}
