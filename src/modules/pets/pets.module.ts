import { Module } from '@nestjs/common';

import { CatalogModule } from '../catalog/catalog.module.js';
import { MediaModule } from '../media/media.module.js';
import { SessionModule } from '../session/session.module.js';
import { PetsController } from './pets.controller.js';
import { PetsService } from './pets.service.js';

@Module({
  imports: [SessionModule, CatalogModule, MediaModule],
  controllers: [PetsController],
  providers: [PetsService],
})
export class PetsModule {}
