import { Module } from '@nestjs/common';

import { AdminModule } from '../admin/admin.module.js';
import { SessionModule } from '../session/session.module.js';
import { AdminMediaController } from './admin-media.controller.js';
import { MediaSweepService } from './media-sweep.service.js';
import { MediaService } from './media.service.js';
import { UploadsController } from './uploads.controller.js';

@Module({
  imports: [SessionModule, AdminModule],
  controllers: [UploadsController, AdminMediaController],
  providers: [MediaService, MediaSweepService],
  exports: [MediaService, MediaSweepService],
})
export class MediaModule {}
