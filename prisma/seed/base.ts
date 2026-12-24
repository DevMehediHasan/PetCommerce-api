/**
 * seed:base — reference data every environment needs: locations, admin roles + permissions,
 * default settings. Safe in production and idempotent: re-running inserts what is missing and
 * never overwrites settings an admin has changed.
 */
import { pathToFileURL } from 'node:url';

import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { PERMISSIONS, ROLES, type AdminRoleCode } from '../../src/modules/admin/permissions.js';
import { areas, districts, divisions } from './data/mocks/locations.js';
import { siteConfig } from './data/site.js';
import { createSeedClient, databaseUrl, runSeed } from './lib/client.js';

/** Default runtime settings (key → JSON). Money in poisha. */
export const DEFAULT_SETTINGS: Record<string, unknown> = {
  shipping: {
    zones: {
      inside_dhaka: {
        fee: siteConfig.shipping.zones.inside_dhaka.charge,
        eta: '1–2 days',
        label: 'Inside Dhaka',
      },
      outside_dhaka: {
        fee: siteConfig.shipping.zones.outside_dhaka.charge,
        eta: '3–5 days',
        label: 'Outside Dhaka',
      },
    },
    freeShippingThreshold: siteConfig.shipping.freeShippingThreshold,
    note: siteConfig.shipping.note,
  },
  orders: {
    maxQuantityPerItem: siteConfig.orderLimits.maxQuantityPerItem,
    /** Unpaid online orders are cancelled after this many minutes. */
    paymentExpiryMinutes: 30,
    /** Hoarding guard: unpaid pending online orders allowed per phone and per user. */
    maxUnpaidOnlineOrders: 2,
    /** Hoarding guard: pending (not yet confirmed) COD orders allowed per phone and per user. */
    maxPendingCodOrders: 3,
  },
  catalog: {
    lowStockThreshold: siteConfig.catalog.lowStockThreshold,
    /** "New" badge for products created within this many days. */
    newProductDays: 30,
    pageSize: siteConfig.catalog.pageSize,
  },
  returns: {
    returnWindowDays: siteConfig.policies.returnWindowDays,
    refundProcessingDays: siteConfig.policies.refundProcessingDays,
    refundMethods: [...siteConfig.policies.refundMethods],
  },
};

export async function seedBase(prisma: PrismaClient): Promise<Record<string, number>> {
  // Locations keep the frontend's mockId() ids (addresses and the demo data reference them).
  await prisma.division.createMany({
    data: divisions.map((d) => ({ id: d.id, name: d.name })),
    skipDuplicates: true,
  });
  await prisma.district.createMany({
    data: districts.map((d) => ({
      id: d.id,
      divisionId: d.divisionId,
      name: d.name,
      shippingZone: d.shippingZone,
    })),
    skipDuplicates: true,
  });
  await prisma.area.createMany({
    data: areas.map((a) => ({
      id: a.id,
      districtId: a.districtId,
      name: a.name,
      shippingZone: a.shippingZone,
    })),
    skipDuplicates: true,
  });

  for (const [code, description] of Object.entries(PERMISSIONS)) {
    await prisma.permission.upsert({
      where: { code },
      create: { code, description },
      update: { description },
    });
  }
  const permissionIds = new Map(
    (await prisma.permission.findMany({ select: { id: true, code: true } })).map((p) => [
      p.code,
      p.id,
    ]),
  );
  for (const [code, role] of Object.entries(ROLES) as Array<
    [AdminRoleCode, (typeof ROLES)[AdminRoleCode]]
  >) {
    const saved = await prisma.role.upsert({
      where: { code },
      create: { code, name: role.name },
      update: { name: role.name },
    });
    // The code (src/modules/admin/permissions.ts) is the source of truth: the DB mirror is
    // synced exactly, so a grant removed in code disappears here too.
    const granted = role.permissions.map((permission) => permissionIds.get(permission)!);
    await prisma.rolePermission.deleteMany({
      where: { roleId: saved.id, permissionId: { notIn: granted } },
    });
    await prisma.rolePermission.createMany({
      data: granted.map((permissionId) => ({ roleId: saved.id, permissionId })),
      skipDuplicates: true,
    });
  }
  // Permissions no longer in the code (their grants cascade).
  await prisma.permission.deleteMany({ where: { code: { notIn: Object.keys(PERMISSIONS) } } });

  await prisma.setting.createMany({
    data: Object.entries(DEFAULT_SETTINGS).map(([key, value]) => ({ key, value: value as object })),
    skipDuplicates: true,
  });

  return {
    divisions: await prisma.division.count(),
    districts: await prisma.district.count(),
    areas: await prisma.area.count(),
    roles: await prisma.role.count(),
    permissions: await prisma.permission.count(),
    rolePermissions: await prisma.rolePermission.count(),
    settings: await prisma.setting.count(),
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const prisma = createSeedClient(databaseUrl());
  await runSeed('seed:base', () => seedBase(prisma));
  await prisma.$disconnect();
}
