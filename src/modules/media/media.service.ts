import { randomUUID } from 'node:crypto';

import { Injectable, Logger } from '@nestjs/common';
import sharp, { type OutputInfo } from 'sharp';

import type { ImageAsset } from '../../contract/types/index.js';
import { AppException } from '../../core/errors/app-exception.js';
import { ErrorCode } from '../../core/errors/error-codes.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { RateLimitService } from '../../core/rate-limit/rate-limit.service.js';
import { StorageService } from '../../core/storage/storage.service.js';
import { type Clock, InjectClock } from '../../core/time/clock.js';
import type { Media, MediaPurpose, Prisma } from '../../generated/prisma/client.js';
import { sniffImageType } from './image-type.js';
import type { UploadedFile } from './multipart.js';

export const PET_PHOTO = {
  /** Same limit and message as the frontend (pet-photo.ts) and the mock. */
  maxBytes: 2 * 1024 * 1024,
  tooLargeMessage: 'The photo must be 2 MB or smaller.',
  /** Longest side after resizing. */
  maxEdge: 1024,
  quality: 82,
  /** Decompression-bomb guard: a small file can still decode to a huge bitmap. */
  maxInputPixels: 40_000_000,
} as const;

/** Uploads per customer per hour (image processing is CPU-heavy). */
export const UPLOAD_LIMIT = { name: 'upload-pet-photo', limit: 20, windowSeconds: 3600 } as const;

/** Admin catalog images (public bucket, `catalog/` prefix). */
export const CATALOG_IMAGE = {
  maxBytes: 10 * 1024 * 1024,
  tooLargeMessage: 'The image must be 10 MB or smaller.',
  maxEdge: 2000,
  quality: 82,
  maxInputPixels: 40_000_000,
  /** Smallest accepted width and height per purpose (product zoom needs real pixels). */
  minEdge: { product: 600, category: 300, brand: 100, banner: 600, blog: 300, page: 100 },
} as const;

export type CatalogImagePurpose = keyof typeof CATALOG_IMAGE.minEdge;

/** Purposes of admin uploads (the public images staff manage). */
const ADMIN_PURPOSES: CatalogImagePurpose[] = [
  'product',
  'category',
  'brand',
  'banner',
  'blog',
  'page',
];

/** Admin uploads per admin per hour. */
export const ADMIN_UPLOAD_LIMIT = {
  name: 'upload-admin-media',
  limit: 300,
  windowSeconds: 3600,
} as const;

/** What an admin form sends to use an uploaded image. */
export interface ImageInput {
  mediaId: string;
  alt: string;
}

/** jsonb ImageAsset as stored on catalog rows (mediaId is never sent to the shop). */
export type StoredImage = {
  url: string;
  alt: string;
  width: number;
  height: number;
  mediaId: string;
};

export interface AdminMediaView {
  id: string;
  purpose: MediaPurpose;
  url: string;
  width: number;
  height: number;
  bytes: number;
  createdAt: string;
}

const mediaNotFound = () =>
  new AppException(
    422,
    ErrorCode.MEDIA_NOT_FOUND,
    'The image was not found (it may have been removed). Upload it again.',
  );

const unsupported = () =>
  new AppException(415, ErrorCode.UNSUPPORTED_FILE, 'Use a JPG, PNG or WebP image.');

/**
 * Uploaded images. Every upload is decoded and re-encoded to WebP by sharp: metadata (EXIF, GPS,
 * ICC comments) is dropped, the EXIF orientation is applied first, the size is capped, and the
 * object key is random — nothing from the client's file name or type is kept.
 */
@Injectable()
export class MediaService {
  private readonly logger = new Logger(MediaService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly limits: RateLimitService,
    @InjectClock() private readonly clock: Clock,
  ) {}

  /** Throws 429 when the customer (or admin) has uploaded too much in the last hour. */
  async assertUploadAllowed(
    ownerId: string,
    limit: { name: string; limit: number; windowSeconds: number } = UPLOAD_LIMIT,
  ): Promise<void> {
    let allowed = true;
    let retryAfterSeconds: number = limit.windowSeconds;
    try {
      const result = await this.limits.hit(limit.name, ownerId, limit.limit, limit.windowSeconds);
      allowed = result.allowed;
      retryAfterSeconds = result.resetSeconds;
    } catch (error) {
      // Redis down: fail open (logged-in customers only; the per-IP global limit still applies).
      this.logger.warn(`Upload rate limit unavailable: ${(error as Error).message}`);
    }
    if (!allowed) {
      throw new AppException(
        429,
        ErrorCode.RATE_LIMITED,
        'Too many uploads. Please try again later.',
        { retryAfterSeconds },
      );
    }
  }

  /** POST /uploads/pet-photo → ImageAsset (201). */
  async uploadPetPhoto(userId: string, file: UploadedFile | undefined): Promise<ImageAsset> {
    if (!file || file.size === 0) {
      throw new AppException(422, ErrorCode.VALIDATION_FAILED, 'Choose a photo to upload.');
    }
    if (file.size > PET_PHOTO.maxBytes) {
      throw new AppException(413, ErrorCode.FILE_TOO_LARGE, PET_PHOTO.tooLargeMessage);
    }
    const output = await reencode(file.buffer, PET_PHOTO);
    const media = await this.store('pets', output, { ownerUserId: userId, purpose: 'pet_photo' });
    return { url: media.url, alt: '', width: media.width, height: media.height };
  }

  /** POST /admin/media: an admin image (catalog or content) → 201 AdminMediaView. */
  async uploadCatalogImage(
    adminId: string,
    purpose: CatalogImagePurpose,
    file: UploadedFile | undefined,
  ): Promise<AdminMediaView> {
    if (!file || file.size === 0) {
      throw new AppException(422, ErrorCode.VALIDATION_FAILED, 'Choose an image to upload.');
    }
    if (file.size > CATALOG_IMAGE.maxBytes) {
      throw new AppException(413, ErrorCode.FILE_TOO_LARGE, CATALOG_IMAGE.tooLargeMessage);
    }
    const minEdge = CATALOG_IMAGE.minEdge[purpose];
    const output = await reencode(file.buffer, CATALOG_IMAGE, minEdge);
    const media = await this.store('catalog', output, { ownerAdminId: adminId, purpose });
    return toAdminMedia(media);
  }

  /**
   * Uses an uploaded catalog image, INSIDE the caller's transaction. The UPDATE locks the media
   * row until the caller commits, so the sweep (which locks the row before its final check)
   * either deletes it first (→ 422 MEDIA_NOT_FOUND here, nothing references the deleted file)
   * or waits and then sees the new reference and keeps the file.
   */
  async attach(
    tx: Prisma.TransactionClient,
    input: ImageInput,
    purposes: readonly CatalogImagePurpose[],
  ): Promise<StoredImage> {
    const rows = await tx.$queryRaw<Array<{ url: string; width: number; height: number }>>`
      UPDATE media SET detached_at = NULL
      WHERE id = ${input.mediaId}::uuid AND purpose::text = ANY(${[...purposes]}::text[])
      RETURNING url, width, height`;
    const row = rows[0];
    if (!row) throw mediaNotFound();
    return {
      url: row.url,
      alt: input.alt,
      width: row.width,
      height: row.height,
      mediaId: input.mediaId,
    };
  }

  /**
   * Images an article body (blog post, page) uses, by URL, INSIDE the caller's transaction: same
   * locking as attach(). Every URL must be an admin upload; returns the ones that are not.
   */
  async attachUrls(tx: Prisma.TransactionClient, urls: readonly string[]): Promise<string[]> {
    if (!urls.length) return [];
    const rows = await tx.$queryRaw<Array<{ url: string }>>`
      UPDATE media SET detached_at = NULL
      WHERE url = ANY(${[...urls]}::text[])
        AND purpose::text = ANY(${ADMIN_PURPOSES}::text[])
      RETURNING url`;
    const found = new Set(rows.map((row) => row.url));
    return urls.filter((url) => !found.has(url));
  }

  /**
   * An article body stopped using these image URLs: start their 7-day grace period. The sweep
   * still keeps any of them that another row uses by then.
   */
  async detachUrls(tx: Prisma.TransactionClient, urls: readonly string[]): Promise<void> {
    if (!urls.length) return;
    await tx.media.updateMany({
      where: { url: { in: [...urls] }, detachedAt: null },
      data: { detachedAt: this.clock.now() },
    });
  }

  /**
   * An entity stopped using an image (replaced or removed): start its 7-day grace period. The
   * sweep deletes it only if no row references its URL by then. `keep`: media still used.
   */
  async detach(
    tx: Prisma.TransactionClient,
    previous: unknown,
    keep: readonly string[] = [],
  ): Promise<void> {
    const mediaId = storedMediaId(previous);
    if (!mediaId || keep.includes(mediaId)) return;
    await tx.media.updateMany({
      where: { id: mediaId, detachedAt: null },
      data: { detachedAt: this.clock.now() },
    });
  }

  /** Uploads the re-encoded image, then records it; a failed DB write removes the object. */
  private async store(
    prefix: 'pets' | 'catalog',
    output: { data: Buffer; info: OutputInfo },
    owner: { ownerUserId?: string; ownerAdminId?: string; purpose: MediaPurpose },
  ): Promise<Media> {
    const key = `${prefix}/${randomUUID()}.webp`;
    const url = this.storage.publicUrl(key);
    try {
      await this.storage.put(key, output.data, 'image/webp');
    } catch (error) {
      this.logger.error(`Upload to storage failed: ${(error as Error).message}`);
      throw new AppException(
        503,
        ErrorCode.SERVICE_UNAVAILABLE,
        'The image could not be uploaded. Please try again in a few minutes.',
      );
    }
    try {
      return await this.prisma.media.create({
        data: {
          ...owner,
          storageKey: key,
          url,
          mimeType: 'image/webp',
          width: output.info.width,
          height: output.info.height,
          bytes: output.data.length,
          createdAt: this.clock.now(),
        },
      });
    } catch (error) {
      await this.storage.delete(key).catch(() => undefined);
      throw error;
    }
  }

  /** The customer's own uploaded pet photo with this URL, or null. */
  findOwnedPetPhoto(userId: string, url: string): Promise<Media | null> {
    return this.prisma.media.findFirst({
      where: { ownerUserId: userId, purpose: 'pet_photo', url },
    });
  }
}

export function toAdminMedia(media: Media): AdminMediaView {
  return {
    id: media.id,
    purpose: media.purpose,
    url: media.url,
    width: media.width,
    height: media.height,
    bytes: media.bytes,
    createdAt: media.createdAt.toISOString(),
  };
}

/** The mediaId inside a stored ImageAsset json, if any. */
export function storedMediaId(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const id = (value as Record<string, unknown>).mediaId;
  return typeof id === 'string' ? id : null;
}

/**
 * Decode → rotate (EXIF orientation) → fit inside maxEdge → WebP. Metadata (EXIF, GPS, ICC
 * comments) is not copied. Magic bytes first: SVG, GIF, HTML/polyglots never reach the decoder.
 */
async function reencode(
  buffer: Buffer,
  rules: { maxEdge: number; quality: number; maxInputPixels: number },
  minEdge = 0,
): Promise<{ data: Buffer; info: OutputInfo }> {
  if (!sniffImageType(buffer)) throw unsupported();
  try {
    if (minEdge > 0) {
      const meta = await sharp(buffer, {
        limitInputPixels: rules.maxInputPixels,
        failOn: 'error',
      }).metadata();
      if ((meta.width ?? 0) < minEdge || (meta.height ?? 0) < minEdge) {
        throw new AppException(
          422,
          ErrorCode.VALIDATION_FAILED,
          `The image must be at least ${minEdge}×${minEdge} pixels.`,
        );
      }
    }
    return await sharp(buffer, {
      limitInputPixels: rules.maxInputPixels,
      animated: false,
      failOn: 'error',
    })
      .rotate()
      .resize({
        width: rules.maxEdge,
        height: rules.maxEdge,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .webp({ quality: rules.quality })
      .toBuffer({ resolveWithObject: true });
  } catch (error) {
    if (error instanceof AppException) throw error;
    // Corrupt or truncated image, or over the pixel limit.
    throw unsupported();
  }
}
