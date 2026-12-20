import { Controller, Get, Query } from '@nestjs/common';
import { z } from 'zod';

import type { Area, District, Division } from '../../contract/types/index.js';
import { PublicCache } from '../../core/http/public-cache.js';
import { uuidItem } from '../../core/http/query-params.js';
import { LocationsService } from './locations.service.js';

const idParam = z.preprocess((v) => (Array.isArray(v) ? (v[0] as unknown) : v), uuidItem);
const districtsQuery = z.object({ divisionId: idParam });
const areasQuery = z.object({ districtId: idParam });

/** Divisions → districts → areas (thana/upazila) for address forms. Static data: cacheable. */
@Controller('locations')
export class LocationsController {
  constructor(private readonly locations: LocationsService) {}

  @Get('divisions')
  @PublicCache(300, 3600)
  divisions(): Promise<Division[]> {
    return this.locations.divisions();
  }

  @Get('districts')
  @PublicCache(300, 3600)
  districts(
    @Query({ schema: districtsQuery }) query: z.output<typeof districtsQuery>,
  ): Promise<District[]> {
    return this.locations.districts(query.divisionId);
  }

  @Get('areas')
  @PublicCache(300, 3600)
  areas(@Query({ schema: areasQuery }) query: z.output<typeof areasQuery>): Promise<Area[]> {
    return this.locations.areas(query.districtId);
  }
}
