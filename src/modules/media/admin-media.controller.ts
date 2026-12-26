import { Controller, HttpCode, Post, Query, Req, Res } from '@nestjs/common';
import type { Request, Response } from 'express';
import { z } from 'zod';

import { PrismaService } from '../../core/prisma/prisma.service.js';
import { CurrentAdmin, RequirePermission } from '../admin/admin-access.js';
import { AdminSessionService, type AdminPrincipal } from '../admin/admin-session.service.js';
import { AuditService } from '../audit-log/audit.service.js';
import {
  ADMIN_UPLOAD_LIMIT,
  type AdminMediaView,
  CATALOG_IMAGE,
  MediaService,
} from './media.service.js';
import { readSingleFile } from './multipart.js';

const uploadQuery = z.object({
  purpose: z.enum(['product', 'category', 'brand', 'banner', 'blog', 'page'], {
    error: 'purpose must be product, category, brand, banner, blog or page',
  }),
});

@Controller('admin/media')
export class AdminMediaController {
  constructor(
    private readonly media: MediaService,
    private readonly prisma: PrismaService,
    private readonly sessions: AdminSessionService,
    private readonly audit: AuditService,
  ) {}

  /**
   * multipart/form-data, field "file", ?purpose=product|category|brand|banner|blog|page
   * (blog/page: covers, avatars and images inside the article body): JPG/PNG/WebP up to
   * 10 MB → 201. Re-encoded to WebP (max 2000 px, metadata stripped). Unused uploads are
   * deleted after 24 h; attach one by sending its id ({ mediaId, alt }) in the entity's form.
   */
  @Post()
  @HttpCode(201)
  @RequirePermission('media.upload')
  async upload(
    @CurrentAdmin() admin: AdminPrincipal,
    @Query({ schema: uploadQuery }) query: z.output<typeof uploadQuery>,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<AdminMediaView> {
    await this.media.assertUploadAllowed(admin.adminId, ADMIN_UPLOAD_LIMIT);
    const file = await readSingleFile(request, response, {
      field: 'file',
      maxBytes: CATALOG_IMAGE.maxBytes,
      tooLargeMessage: CATALOG_IMAGE.tooLargeMessage,
    });
    const view = await this.media.uploadCatalogImage(admin.adminId, query.purpose, file);
    await this.audit.record(this.prisma, this.sessions.actor(request, admin.adminId), {
      action: 'media.uploaded',
      entityType: 'media',
      entityId: view.id,
      after: { purpose: view.purpose, url: view.url, width: view.width, height: view.height },
    });
    return view;
  }
}
