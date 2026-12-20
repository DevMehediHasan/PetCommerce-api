import { Injectable } from '@nestjs/common';

import { imageAsset, optional } from '../../contract/mappers.js';
import type { Brand } from '../../contract/types/index.js';
import { AppException } from '../../core/errors/app-exception.js';
import { ErrorCode } from '../../core/errors/error-codes.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';

type BrandRow = Awaited<ReturnType<PrismaService['brand']['findMany']>>[number];

function toBrand(row: BrandRow): Brand {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    ...optional('logo', imageAsset(row.logo)),
    ...optional('description', row.description),
    isFeatured: row.isFeatured,
  };
}

@Injectable()
export class BrandsService {
  constructor(private readonly prisma: PrismaService) {}

  /** By name (localeCompare, like the mock). */
  async list(): Promise<Brand[]> {
    const rows = await this.prisma.brand.findMany({ where: { deletedAt: null } });
    return rows
      .sort((a, b) => a.name.localeCompare(b.name) || a.slug.localeCompare(b.slug))
      .map(toBrand);
  }

  async get(slug: string): Promise<Brand> {
    const row = await this.prisma.brand.findFirst({ where: { slug, deletedAt: null } });
    if (!row) throw new AppException(404, ErrorCode.NOT_FOUND, 'Brand not found');
    return toBrand(row);
  }
}
