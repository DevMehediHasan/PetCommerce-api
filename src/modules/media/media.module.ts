import { Module } from '@nestjs/common';

import { SessionModule } from '../session/session.module.js';
import { MediaService } from './media.service.js';
import { UploadsController } from './uploads.controller.js';

@Module({
  imports: [SessionModule],
  controllers: [UploadsController],
  providers: [MediaService],
  exports: [MediaService],
})
export class MediaModule {}
