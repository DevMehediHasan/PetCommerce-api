import { Module } from '@nestjs/common';

import { LocationsModule } from '../locations/locations.module.js';
import { SessionModule } from '../session/session.module.js';
import { AddressesController } from './addresses.controller.js';
import { AddressesService } from './addresses.service.js';

@Module({
  imports: [LocationsModule, SessionModule],
  controllers: [AddressesController],
  providers: [AddressesService],
  exports: [AddressesService],
})
export class AddressesModule {}
