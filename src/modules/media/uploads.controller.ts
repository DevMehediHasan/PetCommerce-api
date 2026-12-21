import { Controller, Post, Req, Res, UseGuards } from '@nestjs/common';
import type { Request, Response } from 'express';

import type { ImageAsset } from '../../contract/types/index.js';
import {
  CurrentCustomer,
  CustomerAuthGuard,
  type CurrentSession,
} from '../session/customer-auth.guard.js';
import { MediaService, PET_PHOTO } from './media.service.js';
import { readSingleFile } from './multipart.js';

@Controller('uploads')
@UseGuards(CustomerAuthGuard)
export class UploadsController {
  constructor(private readonly media: MediaService) {}

  /** multipart/form-data, field "file": JPG/PNG/WebP up to 2 MB → 201 ImageAsset (WebP). */
  @Post('pet-photo')
  async petPhoto(
    @CurrentCustomer() current: CurrentSession,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<ImageAsset> {
    await this.media.assertUploadAllowed(current.user.id);
    const file = await readSingleFile(request, response, {
      field: 'file',
      maxBytes: PET_PHOTO.maxBytes,
      tooLargeMessage: PET_PHOTO.tooLargeMessage,
    });
    return this.media.uploadPetPhoto(current.user.id, file);
  }
}
