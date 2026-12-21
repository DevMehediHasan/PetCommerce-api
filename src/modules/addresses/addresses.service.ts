import { Injectable } from '@nestjs/common';
import type { z } from 'zod';

import type { Address } from '../../contract/types/index.js';
import type { savedAddressSchema } from '../../contract/validation.js';
import { AppException } from '../../core/errors/app-exception.js';
import { ErrorCode } from '../../core/errors/error-codes.js';
import { isUuid } from '../../core/http/query-params.js';
import { lockKey } from '../../core/prisma/locks.js';
import { PrismaService } from '../../core/prisma/prisma.service.js';
import type { Address as AddressRow, Prisma } from '../../generated/prisma/client.js';
import { type AreaPath, LocationsService } from '../locations/locations.service.js';

export const MAX_ADDRESSES = 10;

export type AddressInput = z.output<typeof savedAddressSchema>;

const notFound = () => new AppException(404, ErrorCode.ADDRESS_NOT_FOUND, 'Address not found.');

/** Default first, then newest (the mock's listAddresses order). */
const LIST_ORDER: Prisma.AddressOrderByWithRelationInput[] = [
  { isDefault: 'desc' },
  { createdAt: 'desc' },
  { id: 'desc' },
];

function toAddress(row: AddressRow, path: AreaPath | undefined): Address {
  return {
    id: row.id,
    userId: row.userId,
    fullName: row.fullName,
    phone: row.phone,
    divisionId: row.divisionId,
    districtId: row.districtId,
    areaId: row.areaId,
    addressLine: row.addressLine,
    ...(row.landmark ? { landmark: row.landmark } : {}),
    divisionName: path?.divisionName ?? '',
    districtName: path?.districtName ?? '',
    areaName: path?.areaName ?? '',
    label: row.label,
    isDefault: row.isDefault,
  };
}

/**
 * Saved addresses (GET/POST /me/addresses, PUT/DELETE /me/addresses/:id, POST …/:id/default).
 * Exactly one default while any address exists (the first one is always default; deleting the
 * default promotes the newest). Every query is scoped to the session's user: another user's id
 * is simply "not found". Writes for one user are serialized with an advisory lock, so the limit
 * and the single default hold under concurrent requests.
 */
@Injectable()
export class AddressesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly locations: LocationsService,
  ) {}

  async list(userId: string): Promise<Address[]> {
    const rows = await this.prisma.address.findMany({ where: { userId }, orderBy: LIST_ORDER });
    const paths = await this.locations.areaPaths(rows.map((r) => r.areaId));
    return rows.map((row) => toAddress(row, paths.get(row.areaId)));
  }

  /** The user's default address (checkout prefill in B4), or null. */
  async findDefault(userId: string): Promise<Address | null> {
    const row = await this.prisma.address.findFirst({ where: { userId }, orderBy: LIST_ORDER });
    if (!row) return null;
    return toAddress(row, (await this.locations.areaPaths([row.areaId])).get(row.areaId));
  }

  async create(userId: string, input: AddressInput): Promise<Address> {
    const path = await this.resolveArea(input);
    const row = await this.prisma.$transaction(async (tx) => {
      await lockKey(tx, `addresses:${userId}`);
      const count = await tx.address.count({ where: { userId } });
      if (count >= MAX_ADDRESSES) {
        throw new AppException(
          422,
          ErrorCode.ADDRESS_LIMIT,
          `You can save up to ${MAX_ADDRESSES} addresses.`,
        );
      }
      const isDefault = input.isDefault || count === 0;
      if (isDefault) await tx.address.updateMany({ where: { userId }, data: { isDefault: false } });
      return tx.address.create({ data: { userId, ...fields(input), isDefault } });
    });
    return toAddress(row, path);
  }

  async update(userId: string, id: string, input: AddressInput): Promise<Address> {
    if (!isUuid(id)) throw notFound();
    const path = await this.resolveArea(input);
    const row = await this.prisma.$transaction(async (tx) => {
      await lockKey(tx, `addresses:${userId}`);
      const current = await tx.address.findFirst({ where: { id, userId } });
      if (!current) throw notFound();
      // Unchecking "default" on the default address keeps it default (one must always exist).
      const isDefault = input.isDefault || current.isDefault;
      if (isDefault && !current.isDefault) {
        await tx.address.updateMany({ where: { userId }, data: { isDefault: false } });
      }
      return tx.address.update({ where: { id }, data: { ...fields(input), isDefault } });
    });
    return toAddress(row, path);
  }

  async remove(userId: string, id: string): Promise<void> {
    if (!isUuid(id)) throw notFound();
    await this.prisma.$transaction(async (tx) => {
      await lockKey(tx, `addresses:${userId}`);
      const current = await tx.address.findFirst({ where: { id, userId } });
      if (!current) throw notFound();
      await tx.address.delete({ where: { id } });
      if (current.isDefault) {
        const next = await tx.address.findFirst({ where: { userId }, orderBy: LIST_ORDER });
        if (next) await tx.address.update({ where: { id: next.id }, data: { isDefault: true } });
      }
    });
  }

  async setDefault(userId: string, id: string): Promise<Address> {
    if (!isUuid(id)) throw notFound();
    const row = await this.prisma.$transaction(async (tx) => {
      await lockKey(tx, `addresses:${userId}`);
      const current = await tx.address.findFirst({ where: { id, userId } });
      if (!current) throw notFound();
      if (current.isDefault) return current;
      await tx.address.updateMany({ where: { userId }, data: { isDefault: false } });
      return tx.address.update({ where: { id }, data: { isDefault: true } });
    });
    return toAddress(row, (await this.locations.areaPaths([row.areaId])).get(row.areaId));
  }

  private async resolveArea(input: AddressInput): Promise<AreaPath> {
    const path = await this.locations.resolveArea(input.divisionId, input.districtId, input.areaId);
    if (!path) {
      throw new AppException(422, ErrorCode.VALIDATION_FAILED, 'Please select a valid area.', {
        fieldErrors: { areaId: ['Invalid area'] },
      });
    }
    return path;
  }
}

function fields(input: AddressInput) {
  return {
    label: input.label,
    fullName: input.fullName,
    phone: input.phone,
    divisionId: input.divisionId,
    districtId: input.districtId,
    areaId: input.areaId,
    addressLine: input.addressLine,
    landmark: input.landmark ?? null,
  };
}
