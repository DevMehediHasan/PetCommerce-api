import { execSync } from 'node:child_process';

import { verify } from '@node-rs/argon2';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { seedBase } from '../../prisma/seed/base.js';
import { coupons } from '../../prisma/seed/data/mocks/coupons.js';
import { DEMO_USER, demoOrders } from '../../prisma/seed/data/mocks/orders.js';
import { products, reviews } from '../../prisma/seed/data/mocks/products.js';
import {
  DEMO_ADMIN_PASSWORD,
  DEMO_ADMINS,
  DEMO_USER_ID,
  seedDemo,
} from '../../prisma/seed/demo.js';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { recomputeProductAggregates } from '../../src/modules/catalog/product-aggregates.js';
import { assertTestDatabase, createTestPrisma, truncateAll } from '../helpers/db.js';

let prisma: PrismaClient;

/** Every denormalized product column, as plain values for comparison. */
async function aggregateSnapshot() {
  return prisma.$queryRaw<Array<Record<string, unknown>>>`
    SELECT id, listing_price, listing_compare_at_price, in_stock, default_variant_id,
      variant_count, rating_average::text AS rating_average, rating_count, sold_count,
      search_vector::text AS search_vector
    FROM products ORDER BY id`;
}

/** The frontend mock's own listing rules (src/lib/api/mock/catalog.ts), computed in JS. */
function expectedFromMock(product: (typeof products)[number]) {
  const sorted = [...product.variants].sort((a, b) => a.price - b.price);
  const listing = sorted.find((v) => v.stock > 0) ?? sorted[0];
  const purchasable =
    product.variants.find((v) => v.isDefault && v.stock > 0) ??
    product.variants.find((v) => v.stock > 0);
  return {
    listing_price: listing?.price ?? null,
    listing_compare_at_price: listing?.compareAtPrice ?? null,
    in_stock: product.variants.some((v) => v.stock > 0),
    default_variant_id: purchasable?.id ?? null,
    variant_count: product.variants.length,
    rating_average: product.ratingAverage.toFixed(2),
    rating_count: product.ratingCount,
    sold_count: product.soldCount,
  };
}

beforeAll(async () => {
  prisma = createTestPrisma();
  await truncateAll(prisma);
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe('seed:base', () => {
  it('is idempotent and never overwrites changed settings', async () => {
    const first = await seedBase(prisma);
    expect(first).toMatchObject({ divisions: 8, districts: 64, areas: 189, roles: 4, settings: 4 });
    await prisma.setting.update({
      where: { key: 'orders' },
      data: { value: { maxQuantityPerItem: 5 } },
    });
    expect(await seedBase(prisma)).toEqual(first);
    const orders = await prisma.setting.findUniqueOrThrow({ where: { key: 'orders' } });
    expect(orders.value).toEqual({ maxQuantityPerItem: 5 });
  });

  it('grants every permission to admin and fewer to the other roles', async () => {
    const roles = await prisma.role.findMany({
      include: { _count: { select: { permissions: true } } },
    });
    const count = new Map(roles.map((r) => [r.code, r._count.permissions]));
    const total = await prisma.permission.count();
    expect(count.get('admin')).toBe(total);
    for (const code of ['manager', 'order_handler', 'editor'] as const) {
      expect(count.get(code)).toBeLessThan(total);
    }
  });
});

describe('seed:demo', () => {
  let counts: Record<string, number>;

  beforeAll(async () => {
    await truncateAll(prisma);
    counts = await seedDemo(prisma);
  }, 120_000);

  it('reproduces the mock shop', () => {
    expect(counts).toMatchObject({
      products: products.length,
      variants: products.reduce((sum, p) => sum + p.variants.length, 0),
      reviews: reviews.length,
      coupons: coupons.length,
      orders: demoOrders.length,
      customers: 1,
      admins: DEMO_ADMINS.length,
    });
  });

  it('is idempotent', async () => {
    expect(await seedDemo(prisma)).toEqual(counts);
  });

  it('denormalized product columns equal a fresh recompute', async () => {
    const stored = await aggregateSnapshot();
    await recomputeProductAggregates(prisma);
    expect(await aggregateSnapshot()).toEqual(stored);
  });

  it('denormalized product columns equal the frontend mock values', async () => {
    const rows = new Map((await aggregateSnapshot()).map((row) => [row.id as string, row]));
    for (const product of products) {
      const { id: _id, search_vector: _sv, ...row } = rows.get(product.id)!;
      expect({ slug: product.slug, ...row }).toEqual({
        slug: product.slug,
        ...expectedFromMock(product),
      });
    }
  });

  it('makes products searchable', async () => {
    const hits = await prisma.$queryRaw<Array<{ slug: string }>>`
      SELECT slug FROM products WHERE search_vector @@ plainto_tsquery('simple', 'royal canin')`;
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.every((h) => h.slug.includes('royal-canin'))).toBe(true);
  });

  it('demo orders match the mock totals and are linked to the demo customer', async () => {
    const orders = await prisma.order.findMany({ orderBy: { orderNumber: 'asc' } });
    expect(orders.map((o) => o.orderNumber)).toEqual(demoOrders.map((o) => o.orderNumber));
    for (const [index, order] of orders.entries()) {
      const mock = demoOrders[index]!;
      expect(order.userId).toBe(DEMO_USER_ID);
      expect(order.total).toBe(mock.total);
      // API shippingFee = shipping_fee − shipping_discount (the mock's free shipping is 0).
      expect(order.shippingFee - order.shippingDiscount).toBe(mock.shippingFee);
      expect(order.status).toBe(mock.status);
    }
    expect(await prisma.payment.count()).toBe(1);
    expect(await prisma.refund.count()).toBe(1);
  });

  it('leaves the order number sequence at PS-250201', async () => {
    const [row] = await prisma.$queryRaw<Array<{ next: bigint }>>`
      SELECT last_value + CASE WHEN is_called THEN 1 ELSE 0 END AS next FROM order_number_seq`;
    expect(Number(row?.next)).toBe(250201);
  });

  it('demo passwords are argon2id hashes', async () => {
    const user = await prisma.user.findUniqueOrThrow({ where: { phone: DEMO_USER.phone } });
    expect(user.passwordHash).toMatch(/^\$argon2id\$/);
    expect(await verify(user.passwordHash!, DEMO_USER.password)).toBe(true);
    const admin = await prisma.adminUser.findUniqueOrThrow({
      where: { email: 'admin@petshop.test' },
      include: { role: true },
    });
    expect(admin.role.code).toBe('admin');
    expect(await verify(admin.passwordHash, DEMO_ADMIN_PASSWORD)).toBe(true);
  });

  it('refuses NODE_ENV=production and writes nothing', async () => {
    await truncateAll(prisma);
    let exitCode = 0;
    try {
      execSync('pnpm -s seed:demo', {
        env: { ...process.env, NODE_ENV: 'production', DATABASE_URL: assertTestDatabase() },
        stdio: 'pipe',
      });
    } catch (error) {
      exitCode = (error as { status?: number }).status ?? 1;
    }
    expect(exitCode).not.toBe(0);
    expect(await prisma.product.count()).toBe(0);
    expect(await prisma.user.count()).toBe(0);
  });
});
