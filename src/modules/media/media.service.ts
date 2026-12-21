import { randomUUID } from 'node:crypto';

import { Injectable, Logger } from '@nestjs/common';
import sharp, { type OutputInfo } from 'sharp';

import type { ImageAsset } from '../../contract/types/index.js';
import { AppException } from '../../core/errors/app-exception.js';
import { ErrorCode } from '../../core/errors/error-codes.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import { RateLimitService } from '../../core/rate-limit/rate-limit.service.js';
import { StorageService } from '../../core/storage/storage.service.js';
import type { Media } from '../../generated/prisma/client.js';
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
  ) {}

  /** Throws 429 when the customer has uploaded too much in the last hour. */
  async assertUploadAllowed(userId: string): Promise<void> {
    let allowed = true;
    let retryAfterSeconds: number = UPLOAD_LIMIT.windowSeconds;
    try {
      const result = await this.limits.hit(
        UPLOAD_LIMIT.name,
        userId,
        UPLOAD_LIMIT.limit,
        UPLOAD_LIMIT.windowSeconds,
      );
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
    if (!sniffImageType(file.buffer)) throw unsupported();

    let output: { data: Buffer; info: OutputInfo };
    try {
      output = await sharp(file.buffer, {
        limitInputPixels: PET_PHOTO.maxInputPixels,
        animated: false,
        failOn: 'error',
      })
        .rotate()
        .resize({
          width: PET_PHOTO.maxEdge,
          height: PET_PHOTO.maxEdge,
          fit: 'inside',
          withoutEnlargement: true,
        })
        .webp({ quality: PET_PHOTO.quality })
        .toBuffer({ resolveWithObject: true });
    } catch {
      // Corrupt or truncated image, or over the pixel limit.
      throw unsupported();
    }

    const key = `pets/${randomUUID()}.webp`;
    const url = this.storage.publicUrl(key);
    try {
      await this.storage.put(key, output.data, 'image/webp');
    } catch (error) {
      this.logger.error(`Upload to storage failed: ${(error as Error).message}`);
      throw new AppException(
        503,
        ErrorCode.SERVICE_UNAVAILABLE,
        'The photo could not be uploaded. Please try again in a few minutes.',
      );
    }
    try {
      await this.prisma.media.create({
        data: {
          ownerUserId: userId,
          purpose: 'pet_photo',
          storageKey: key,
          url,
          mimeType: 'image/webp',
          width: output.info.width,
          height: output.info.height,
          bytes: output.data.length,
        },
      });
    } catch (error) {
      await this.storage.delete(key).catch(() => undefined);
      throw error;
    }
    return { url, alt: '', width: output.info.width, height: output.info.height };
  }

  /** The customer's own uploaded pet photo with this URL, or null. */
  findOwnedPetPhoto(userId: string, url: string): Promise<Media | null> {
    return this.prisma.media.findFirst({
      where: { ownerUserId: userId, purpose: 'pet_photo', url },
    });
  }
}
