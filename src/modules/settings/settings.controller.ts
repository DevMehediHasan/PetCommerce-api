import { Controller, Get } from '@nestjs/common';

import { PublicCache } from '../../core/http/public-cache.js';
import type { PublicSettings } from './settings.schema.js';
import { SettingsService } from './settings.service.js';

@Controller('settings')
export class SettingsController {
  constructor(private readonly settings: SettingsService) {}

  /** Shipping zones/charges, free shipping threshold, order and catalog limits, return policy. */
  @Get('public')
  @PublicCache()
  getPublic(): Promise<PublicSettings> {
    return this.settings.getPublic();
  }
}
