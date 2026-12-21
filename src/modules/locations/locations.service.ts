import { Injectable } from '@nestjs/common';

import type { Area, District, Division } from '../../contract/types/index.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';

/** An area with its district and division (names resolved). */
export interface AreaPath {
  divisionId: string;
  divisionName: string;
  districtId: string;
  districtName: string;
  areaId: string;
  areaName: string;
  shippingZone: 'inside_dhaka' | 'outside_dhaka';
}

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

  /** Area → district → division for each id (unknown ids are absent from the map). */
  async areaPaths(areaIds: readonly string[]): Promise<Map<string, AreaPath>> {
    const ids = [...new Set(areaIds)];
    if (!ids.length) return new Map();
    const rows = await this.prisma.$queryRaw<AreaPath[]>`
      SELECT dv.id AS "divisionId", dv.name AS "divisionName",
        d.id AS "districtId", d.name AS "districtName",
        a.id AS "areaId", a.name AS "areaName", a.shipping_zone::text AS "shippingZone"
      FROM areas a
      JOIN districts d ON d.id = a.district_id
      JOIN divisions dv ON dv.id = d.division_id
      WHERE a.id = ANY(${ids}::uuid[])`;
    return new Map(rows.map((row) => [row.areaId, row]));
  }

  /** The area when division → district → area is a consistent chain, else null. */
  async resolveArea(
    divisionId: string,
    districtId: string,
    areaId: string,
  ): Promise<AreaPath | null> {
    const path = (await this.areaPaths([areaId])).get(areaId);
    return path && path.districtId === districtId && path.divisionId === divisionId ? path : null;
  }
}
