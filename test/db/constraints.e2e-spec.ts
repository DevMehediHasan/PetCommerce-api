import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { createTestPrisma, truncateAll } from '../helpers/db.js';

let prisma: PrismaClient;

/** Asserts that a write is rejected by the named constraint (CHECK, unique index or trigger). */
async function expectRejected(write: Promise<unknown>, constraint: RegExp | string): Promise<void> {
  let error: unknown;
  try {
    await write;
  } catch (caught) {
    error = caught;
  }
  expect(error, 'write should have been rejected').toBeDefined();
  const message = `${(error as Error).message} ${JSON.stringify((error as { meta?: unknown }).meta ?? {})}`;
  expect(message).toMatch(constraint);
}

const PHONE = '01712345678';
const ADDRESS_SNAPSHOT = {
  fullName: 'Test Customer',
  phone: PHONE,
  divisionId: '00000000-0000-4000-8000-000000000001',
  districtId: '00000000-0000-4000-8000-000000000002',
  areaId: '00000000-0000-4000-8000-000000000003',
  addressLine: 'House 1, Road 1',
  divisionName: 'Dhaka',
  districtName: 'Dhaka',
  areaName: 'Dhanmondi',
};

/** Minimal catalog + customer used by most tests. */
async function seedBasics() {
  const division = await prisma.division.create({ data: { name: 'Dhaka' } });
  const district = await prisma.district.create({
    data: { name: 'Dhaka', divisionId: division.id, shippingZone: 'inside_dhaka' },
  });
  const area = await prisma.area.create({
    data: { name: 'Dhanmondi', districtId: district.id, shippingZone: 'inside_dhaka' },
  });
  const category = await prisma.category.create({
    data: { slug: 'dog', path: 'dog', name: 'Dog', isPetType: true },
  });
  const product = await prisma.product.create({
    data: {
      slug: 'dry-food',
      name: 'Dry Food',
      shortDescription: 'Food',
      description: 'Food',
      categoryId: category.id,
      status: 'active',
    },
  });
  const variant = await prisma.productVariant.create({
    data: {
      productId: product.id,
      sku: 'DF-1',
      name: '1 kg',
      price: 50_000,
      stock: 5,
      isDefault: true,
    },
  });
  const user = await prisma.user.create({ data: { name: 'Test Customer', phone: PHONE } });
  return { division, district, area, category, product, variant, user };
}

type Basics = Awaited<ReturnType<typeof seedBasics>>;

function orderData(overrides: Record<string, unknown> = {}) {
  return {
    phone: PHONE,
    paymentMethod: 'cod' as const,
    subtotal: 100_000,
    itemDiscount: 0,
    shippingFee: 6_000,
    shippingDiscount: 0,
    total: 106_000,
    shippingZone: 'inside_dhaka' as const,
    shippingAddress: ADDRESS_SNAPSHOT,
    ...overrides,
  };
}

beforeAll(() => {
  prisma = createTestPrisma();
});

afterAll(async () => {
  await prisma.$disconnect();
});

beforeEach(async () => {
  await truncateAll(prisma);
});

describe('Database conventions', () => {
  it('generates UUID v7 ids in Postgres', async () => {
    const division = await prisma.division.create({ data: { name: 'Khulna' } });
    expect(division.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it('accepts the frontend mockId UUIDs (v4-shaped) as ids', async () => {
    const id = '5f0c6a8e-1d2b-4c3d-9e4f-0a1b2c3d4e5f';
    await expect(prisma.division.create({ data: { id, name: 'Sylhet' } })).resolves.toMatchObject({
      id,
    });
  });

  it('stores every timestamp as timestamptz', async () => {
    const rows = await prisma.$queryRaw<Array<{ table_name: string; column_name: string }>>`
      SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND data_type = 'timestamp without time zone'`;
    expect(rows).toEqual([]);
  });

  it('never stores money as floating point', async () => {
    const rows = await prisma.$queryRaw<Array<{ table_name: string; column_name: string }>>`
      SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND data_type IN ('real', 'double precision', 'money')`;
    expect(rows).toEqual([]);
  });

  it('numbers orders PS-250201, PS-250202, ... and restarts after a test reset', async () => {
    const first = await prisma.order.create({ data: orderData() });
    const second = await prisma.order.create({ data: orderData() });
    expect([first.orderNumber, second.orderNumber]).toEqual(['PS-250201', 'PS-250202']);
    await truncateAll(prisma);
    expect((await prisma.order.create({ data: orderData() })).orderNumber).toBe('PS-250201');
  });

  it('writes and searches the products.search_vector (tsvector) column with raw SQL', async () => {
    const { product } = await seedBasics();
    await prisma.$executeRaw`
      UPDATE products SET search_vector = to_tsvector('simple', name || ' ' || 'Royal Canin')
      WHERE id = ${product.id}::uuid`;
    const hits = await prisma.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM products WHERE search_vector @@ plainto_tsquery('simple', 'royal food')`;
    expect(hits.map((hit) => hit.id)).toEqual([product.id]);
  });
});

describe('Customers', () => {
  it('rejects a malformed phone', async () => {
    await expectRejected(
      prisma.user.create({ data: { name: 'X', phone: '+8801712345678' } }),
      'users_phone_format',
    );
  });

  it('treats emails case-insensitively (citext unique)', async () => {
    await prisma.user.create({
      data: { name: 'A', phone: '01711111111', email: 'Demo@PetShop.test' },
    });
    await expectRejected(
      prisma.user.create({ data: { name: 'B', phone: '01722222222', email: 'demo@petshop.test' } }),
      /email|Unique constraint/i,
    );
  });

  it('allows one default address per user', async () => {
    const b = await seedBasics();
    const address = {
      userId: b.user.id,
      label: 'home' as const,
      fullName: 'Test',
      phone: PHONE,
      divisionId: b.division.id,
      districtId: b.district.id,
      areaId: b.area.id,
      addressLine: 'House 1',
    };
    await prisma.address.create({ data: { ...address, isDefault: true } });
    await prisma.address.create({ data: { ...address, isDefault: false } });
    await expectRejected(
      prisma.address.create({ data: { ...address, isDefault: true } }),
      /addresses_one_default_per_user|Unique constraint/,
    );
  });

  it('requires exactly one media owner', async () => {
    await expectRejected(
      prisma.media.create({
        data: {
          purpose: 'pet_photo',
          storageKey: 'k1',
          url: 'u',
          mimeType: 'image/webp',
          width: 1,
          height: 1,
          bytes: 1,
        },
      }),
      'media_one_owner',
    );
  });
});

describe('Catalog', () => {
  let b: Basics;
  beforeEach(async () => {
    b = await seedBasics();
  });

  it('rejects negative stock', async () => {
    await expectRejected(
      prisma.productVariant.update({ where: { id: b.variant.id }, data: { stock: -1 } }),
      'product_variants_stock_non_negative',
    );
  });

  it('atomic stock deduction never oversells', async () => {
    const deduct = (quantity: number) =>
      prisma.$executeRaw`UPDATE product_variants SET stock = stock - ${quantity}
        WHERE id = ${b.variant.id}::uuid AND stock >= ${quantity}`;
    expect(await deduct(5)).toBe(1);
    expect(await deduct(1)).toBe(0);
  });

  it('requires compare_at_price above price', async () => {
    await expectRejected(
      prisma.productVariant.update({
        where: { id: b.variant.id },
        data: { compareAtPrice: 50_000 },
      }),
      'product_variants_compare_at_above_price',
    );
  });

  it('allows one live default variant per product', async () => {
    await expectRejected(
      prisma.productVariant.create({
        data: {
          productId: b.product.id,
          sku: 'DF-2',
          name: '2 kg',
          price: 90_000,
          isDefault: true,
        },
      }),
      /product_variants_one_default_per_product|Unique constraint/,
    );
    await prisma.productVariant.update({
      where: { id: b.variant.id },
      data: { deletedAt: new Date() },
    });
    await expect(
      prisma.productVariant.create({
        data: {
          productId: b.product.id,
          sku: 'DF-2',
          name: '2 kg',
          price: 90_000,
          isDefault: true,
        },
      }),
    ).resolves.toBeDefined();
  });

  it('keeps slugs globally unique, soft-deleted rows included', async () => {
    await prisma.product.update({ where: { id: b.product.id }, data: { deletedAt: new Date() } });
    await expectRejected(
      prisma.product.create({
        data: {
          slug: 'dry-food',
          name: 'X',
          shortDescription: 'x',
          description: 'x',
          categoryId: b.category.id,
        },
      }),
      /slug|Unique constraint/,
    );
  });

  it('requires exactly one value per attribute value row', async () => {
    const attribute = await prisma.attribute.create({
      data: { code: 'weight', name: 'Weight', type: 'number' },
    });
    await expectRejected(
      prisma.productAttributeValue.create({
        data: {
          productId: b.product.id,
          attributeId: attribute.id,
          valueText: '1',
          valueNumber: 1,
        },
      }),
      'product_attribute_values_one_value',
    );
  });

  it('keeps one slug redirect per old slug and entity type', async () => {
    const data = { entityType: 'product' as const, oldSlug: 'old-food', targetId: b.product.id };
    await prisma.slugRedirect.create({ data });
    await expectRejected(prisma.slugRedirect.create({ data }), /Unique constraint|old_slug/);
  });
});

describe('Orders, coupons, payments', () => {
  it('rejects a total that does not add up', async () => {
    await expectRejected(
      prisma.order.create({ data: orderData({ total: 99_999 }) }),
      'orders_total_matches',
    );
  });

  it('records free shipping as shipping_discount on the real fee', async () => {
    const order = await prisma.order.create({
      data: orderData({ shippingFee: 6_000, shippingDiscount: 6_000, total: 100_000 }),
    });
    expect(order).toMatchObject({ shippingFee: 6_000, shippingDiscount: 6_000, total: 100_000 });
    await expectRejected(
      prisma.order.create({ data: orderData({ shippingDiscount: 7_000, total: 99_000 }) }),
      'orders_shipping_discount_within_fee',
    );
  });

  it('stores the raw customer IP as inet', async () => {
    const order = await prisma.order.create({ data: orderData({ customerIp: '203.0.113.9' }) });
    const [row] = await prisma.$queryRaw<Array<{ type: string }>>`
      SELECT pg_typeof(customer_ip)::text AS type FROM orders WHERE id = ${order.id}::uuid`;
    expect(row?.type).toBe('inet');
    await expectRejected(
      prisma.order.create({ data: orderData({ customerIp: 'not-an-ip' }) }),
      /inet|invalid input/i,
    );
  });

  it('rejects a line total that does not match price × quantity', async () => {
    const b = await seedBasics();
    const order = await prisma.order.create({ data: orderData() });
    await expectRejected(
      prisma.orderItem.create({
        data: {
          orderId: order.id,
          productId: b.product.id,
          variantId: b.variant.id,
          productSlug: 'dry-food',
          name: 'Dry Food',
          variantName: '1 kg',
          sku: 'DF-1',
          unitPrice: 50_000,
          quantity: 2,
          lineTotal: 90_000,
        },
      }),
      'order_items_line_total_matches',
    );
  });

  it('coupon used_count: the conditional increment stops at usage_limit', async () => {
    const coupon = await prisma.coupon.create({
      data: {
        code: 'LIMITED50',
        description: '৳50 off',
        type: 'fixed',
        value: 5_000,
        startsAt: new Date(),
        usageLimit: 100,
        usedCount: 99,
      },
    });
    const take = () =>
      prisma.$executeRaw`UPDATE coupons SET used_count = used_count + 1
        WHERE id = ${coupon.id}::uuid AND (usage_limit IS NULL OR used_count < usage_limit)`;
    expect(await take()).toBe(1);
    expect(await take()).toBe(0);
    // Even a blind update cannot exceed the limit.
    await expectRejected(
      prisma.coupon.update({ where: { id: coupon.id }, data: { usedCount: 101 } }),
      'coupons_usage_within_limit',
    );
  });

  it('coupon value must fit its type; codes are case-insensitive', async () => {
    const base = { description: 'x', startsAt: new Date() };
    await expectRejected(
      prisma.coupon.create({
        data: { ...base, code: 'BIG', type: 'percentage', value: 150, maxDiscount: 50_000 },
      }),
      'coupons_value_by_type',
    );
    // A percentage coupon needs a cap; other types carry none.
    await expectRejected(
      prisma.coupon.create({ data: { ...base, code: 'NOCAP', type: 'percentage', value: 10 } }),
      'coupons_max_discount_by_type',
    );
    await expectRejected(
      prisma.coupon.create({
        data: { ...base, code: 'FIXCAP', type: 'fixed', value: 10_000, maxDiscount: 5_000 },
      }),
      'coupons_max_discount_by_type',
    );
    await expectRejected(
      prisma.coupon.create({
        data: {
          ...base,
          code: 'PERCUST',
          type: 'fixed',
          value: 10_000,
          usageLimit: 5,
          perCustomerLimit: 6,
        },
      }),
      'coupons_per_customer_within_usage',
    );
    await expectRejected(
      prisma.coupon.create({ data: { ...base, code: 'SHIP', type: 'free_shipping', value: 100 } }),
      'coupons_value_by_type',
    );
    await prisma.coupon.create({
      data: { ...base, code: 'FREESHIP', type: 'free_shipping', value: 0 },
    });
    await expectRejected(
      prisma.coupon.create({
        data: { ...base, code: 'freeship', type: 'free_shipping', value: 0 },
      }),
      /code|Unique constraint/,
    );
  });

  it('allows one coupon redemption per order', async () => {
    const coupon = await prisma.coupon.create({
      data: {
        code: 'WELCOME10',
        description: '10%',
        type: 'percentage',
        value: 10,
        maxDiscount: 50_000,
        startsAt: new Date(),
      },
    });
    const order = await prisma.order.create({
      data: orderData({
        couponId: coupon.id,
        couponCode: 'WELCOME10',
        itemDiscount: 10_000,
        total: 96_000,
      }),
    });
    const redemption = {
      couponId: coupon.id,
      orderId: order.id,
      phone: PHONE,
      discountAmount: 10_000,
    };
    await prisma.couponRedemption.create({ data: redemption });
    await expectRejected(
      prisma.couponRedemption.create({ data: redemption }),
      /order_id|Unique constraint/,
    );
  });

  it('processes a gateway event once (dedupe_key unique)', async () => {
    const event = {
      gateway: 'mock',
      eventType: 'ipn' as const,
      dedupeKey: 'mock:txn-1',
      raw: { ok: true },
    };
    await prisma.paymentEvent.create({ data: event });
    await expectRejected(
      prisma.paymentEvent.create({ data: event }),
      /dedupe_key|Unique constraint/,
    );
  });

  it('rejects non-positive refunds', async () => {
    const order = await prisma.order.create({ data: orderData() });
    await expectRejected(
      prisma.refund.create({ data: { orderId: order.id, amount: 0, method: 'bkash' } }),
      'refunds_amount_positive',
    );
  });
});

describe('Reviews', () => {
  it('rating must be 1–5, one review per user per product', async () => {
    const b = await seedBasics();
    const review = {
      productId: b.product.id,
      userId: b.user.id,
      authorName: 'T',
      body: 'Good',
      status: 'pending' as const,
    };
    await expectRejected(
      prisma.review.create({ data: { ...review, rating: 6 } }),
      'reviews_rating_range',
    );
    await prisma.review.create({ data: { ...review, rating: 5 } });
    await expectRejected(
      prisma.review.create({ data: { ...review, rating: 4 } }),
      /Unique constraint|user_id/,
    );
  });

  it('imported reviews have no user; a linked order item needs a user', async () => {
    const b = await seedBasics();
    const imported = {
      productId: b.product.id,
      authorName: 'Rakib',
      body: 'Nice',
      rating: 5,
      status: 'approved' as const,
    };
    await prisma.review.create({ data: imported });
    await prisma.review.create({ data: imported }); // NULL user ids never collide
    const order = await prisma.order.create({ data: orderData() });
    const item = await prisma.orderItem.create({
      data: {
        orderId: order.id,
        productId: b.product.id,
        variantId: b.variant.id,
        productSlug: 'dry-food',
        name: 'Dry Food',
        variantName: '1 kg',
        sku: 'DF-1',
        unitPrice: 50_000,
        quantity: 2,
        lineTotal: 100_000,
      },
    });
    await expectRejected(
      prisma.review.create({ data: { ...imported, orderItemId: item.id } }),
      'reviews_order_item_needs_user',
    );
  });
});

describe('Audit log', () => {
  it('is append-only', async () => {
    const log = await prisma.auditLog.create({
      data: { action: 'create', entityType: 'product', entityId: 'x' },
    });
    await expectRejected(
      prisma.auditLog.update({ where: { id: log.id }, data: { action: 'tampered' } }),
      /append-only/,
    );
    await expectRejected(prisma.auditLog.delete({ where: { id: log.id } }), /append-only/);
  });
});
