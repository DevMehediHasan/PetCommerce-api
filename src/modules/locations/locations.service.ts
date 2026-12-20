import { Injectable } from '@nestjs/common';

import type { Area, District, Division } from '../../contract/types/index.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';

@Injectable()
export class LocationsService {
  constructor(private readonly prisma: PrismaService) {}

  /** Byte order (COLLATE "C"), like the frontend's plain .sort() of the location data. */
  async divisions(): Promise<Division[]> {
    return this.prisma.$queryRaw<Division[]>`
      SELECT id, name FROM divisions ORDER BY name COLLATE "C", id`;
  }

  async districts(divisionId: string): Promise<District[]> {
    return this.prisma.$queryRaw<District[]>`
      SELECT id, division_id AS "divisionId", name, shipping_zone::text AS "shippingZone"
      FROM districts WHERE division_id = ${divisionId}::uuid
      ORDER BY name COLLATE "C", id`;
  }

  /** Sorted with localeCompare, as the frontend mock does for areas. */
  async areas(districtId: string): Promise<Area[]> {
    const rows = await this.prisma.area.findMany({ where: { districtId } });
    return rows
      .map((a) => ({
        id: a.id,
        districtId: a.districtId,
        name: a.name,
        shippingZone: a.shippingZone,
      }))
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  }
}
