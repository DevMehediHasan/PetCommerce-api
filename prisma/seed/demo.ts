/**
 * seed:demo — the frontend's mock shop as real rows (development only): catalog, reviews,
 * coupons, banners, flash sale, blog, pages, FAQ, the demo customer with demo orders
 * PS-250101..105, and one demo admin per role. Runs seed:base first.
 *
 * Guards: refuses NODE_ENV=production, and a non-local database unless `--force`.
 * Idempotent: rows keep the frontend's deterministic mockId() ids and are inserted only when
 * missing, so re-running never duplicates or overwrites anything.
 */
import { pathToFileURL } from 'node:url';

import { hash } from '@node-rs/argon2';

import { Prisma, type PrismaClient } from '../../src/generated/prisma/client.js';
import { recomputeProductAggregates } from '../../src/modules/catalog/product-aggregates.js';
import { seedBase } from './base.js';
import { faqCategories } from './data/content/faq.js';
import * as pages from './data/content/pages/index.js';
import { attributes } from './data/mocks/attributes.js';
import { blogCategories, blogPosts } from './data/mocks/blog.js';
import { brands } from './data/mocks/brands.js';
import { categories } from './data/mocks/categories.js';
import { banners, flashSale } from './data/mocks/content.js';
import { coupons } from './data/mocks/coupons.js';
import { DEMO_USER, demoOrders } from './data/mocks/orders.js';
import { products, reviews } from './data/mocks/products.js';
import { mockId } from './data/mocks/utils.js';
import { siteConfig } from './data/site.js';
import type { AttributeValue, Category } from '../../src/contract/types/index.js';
import { sanitizeContentHtml } from '../../src/modules/content/admin/html-sanitizer.js';
import { blocksToHtml } from './lib/content-html.js';
import { createSeedClient, databaseUrl, runSeed } from './lib/client.js';
import { assertLocalDatabase, assertNotProduction } from './lib/guard.js';

export const DEMO_USER_ID = mockId('user:demo');
/** Development-only password shared by the demo admins (printed by the seed). */
export const DEMO_ADMIN_PASSWORD = 'DemoAdmin#2026';
export const DEMO_ADMINS = [
  { email: 'admin@petshop.test', name: 'Demo Admin', role: 'admin' },
  { email: 'manager@petshop.test', name: 'Demo Manager', role: 'manager' },
  { email: 'orders@petshop.test', name: 'Demo Order Handler', role: 'order_handler' },
  { email: 'editor@petshop.test', name: 'Demo Editor', role: 'editor' },
] as const;

/** Plain JSON for Prisma Json columns (drops undefined, keeps ImageAsset shape). */
function json(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}

function optionalJson(value: unknown): Prisma.InputJsonValue | undefined {
  return value === undefined || value === null ? undefined : json(value);
}

function categoryPaths(list: readonly Category[]): Map<string, string> {
  const byId = new Map(list.map((c) => [c.id, c]));
  const paths = new Map<string, string>();
  const pathOf = (category: Category): string => {
    const cached = paths.get(category.id);
    if (cached) return cached;
    const parent = category.parentId ? byId.get(category.parentId) : undefined;
    const path = parent ? `${pathOf(parent)}/${category.slug}` : category.slug;
    paths.set(category.id, path);
    return path;
  };
  list.forEach(pathOf);
  return paths;
}

const attributeTypes = new Map(attributes.map((a) => [a.id, a.type]));

/** AttributeValue (frontend shape) → attribute value rows (one per option, or one scalar). */
interface AttributeValueRow {
  id: string;
  attributeId: string;
  optionId?: string;
  valueText?: string;
  valueNumber?: number;
  valueBool?: boolean;
}

function attributeValueRows(
  ownerKey: string,
  values: readonly AttributeValue[],
): AttributeValueRow[] {
  return values.flatMap((value): AttributeValueRow[] => {
    if (value.optionIds?.length) {
      return value.optionIds.map((optionId) => ({
        id: mockId(`attribute-value:${ownerKey}:${value.attributeId}:${optionId}`),
        attributeId: value.attributeId,
        optionId,
      }));
    }
    if (value.value === undefined) return [];
    const base = {
      id: mockId(`attribute-value:${ownerKey}:${value.attributeId}`),
      attributeId: value.attributeId,
    };
    const type = attributeTypes.get(value.attributeId);
    if (type === 'number') return [{ ...base, valueNumber: Number(value.value) }];
    if (type === 'boolean') return [{ ...base, valueBool: Boolean(value.value) }];
    return [{ ...base, valueText: String(value.value) }];
  });
}

async function seedCatalog(tx: Prisma.TransactionClient) {
  await tx.attribute.createMany({
    data: attributes.map((a, position) => ({
      id: a.id,
      code: a.code,
      name: a.name,
      type: a.type,
      unit: a.unit,
      // The mock's array order is the display order (GET /attributes, product specs).
      position,
    })),
    skipDuplicates: true,
  });
  await tx.attributeOption.createMany({
    data: attributes.flatMap((a) =>
      a.options.map((o) => ({
        id: o.id,
        attributeId: a.id,
        value: o.value,
        label: o.label,
        colorHex: o.colorHex,
        position: o.position,
      })),
    ),
    skipDuplicates: true,
  });

  const paths = categoryPaths(categories);
  const depth = (c: Category) => paths.get(c.id)!.split('/').length;
  await tx.category.createMany({
    data: [...categories]
      .sort((a, b) => depth(a) - depth(b))
      .map((c) => ({
        id: c.id,
        parentId: c.parentId,
        slug: c.slug,
        path: paths.get(c.id)!,
        name: c.name,
        description: c.description,
        image: optionalJson(c.image),
        position: c.position,
        isActive: c.isActive,
        isFeatured: c.isFeatured,
        isPetType: c.isPetType,
        seoTitle: c.seo?.title,
        seoDescription: c.seo?.description,
      })),
    skipDuplicates: true,
  });
  await tx.categoryAttribute.createMany({
    data: categories.flatMap((c) =>
      c.attributes.map((ca) => ({
        categoryId: c.id,
        attributeId: ca.attributeId,
        isFilterable: ca.isFilterable,
        isVariantAxis: ca.isVariantAxis,
        position: ca.position,
      })),
    ),
    skipDuplicates: true,
  });

  await tx.brand.createMany({
    data: brands.map((b) => ({
      id: b.id,
      slug: b.slug,
      name: b.name,
      logo: optionalJson(b.logo),
      description: b.description,
      isFeatured: b.isFeatured,
    })),
    skipDuplicates: true,
  });

  await tx.product.createMany({
    data: products.map((p) => ({
      id: p.id,
      slug: p.slug,
      name: p.name,
      shortDescription: p.shortDescription,
      description: p.description,
      categoryId: p.categoryId,
      brandId: p.brandId,
      tags: p.tags,
      status: p.status,
      isFeatured: p.isFeatured,
      seoTitle: p.seo?.title,
      seoDescription: p.seo?.description,
      // Historic popularity from the mock; later changed only by delivered/returned orders.
      soldCount: p.soldCount,
      // Mock products that are not drafts have been public (slug changes must redirect).
      publishedAt: p.status === 'draft' ? null : new Date(p.createdAt),
      createdAt: new Date(p.createdAt),
      updatedAt: new Date(p.updatedAt),
    })),
    skipDuplicates: true,
  });
  await tx.productImage.createMany({
    data: products.flatMap((p) =>
      p.images.map((image, position) => ({
        id: mockId(`product-image:${p.id}:${position}`),
        productId: p.id,
        url: image.url,
        alt: image.alt,
        width: image.width,
        height: image.height,
        position,
      })),
    ),
    skipDuplicates: true,
  });
  await tx.productAttributeValue.createMany({
    data: products.flatMap((p) =>
      attributeValueRows(`product:${p.id}`, p.attributes).map((row) => ({
        ...row,
        productId: p.id,
      })),
    ),
    skipDuplicates: true,
  });

  const variants = products.flatMap((p) => p.variants.map((v) => ({ product: p, variant: v })));
  await tx.productVariant.createMany({
    data: variants.map(({ variant: v }) => ({
      id: v.id,
      productId: v.productId,
      sku: v.sku,
      name: v.name,
      price: v.price,
      compareAtPrice: v.compareAtPrice,
      stock: v.stock,
      image: optionalJson(v.image),
      isDefault: v.isDefault,
      position: v.position,
    })),
    skipDuplicates: true,
  });
  await tx.variantAttributeValue.createMany({
    data: variants.flatMap(({ variant: v }) =>
      attributeValueRows(`variant:${v.id}`, v.attributes).map((row) => ({
        ...row,
        variantId: v.id,
      })),
    ),
    skipDuplicates: true,
  });
  // Opening stock in the ledger, so stock_after always traces back to a movement.
  await tx.inventoryMovement.createMany({
    data: variants
      .filter(({ variant: v }) => v.stock > 0)
      .map(({ product: p, variant: v }) => ({
        id: mockId(`inventory:seed:${v.id}`),
        variantId: v.id,
        delta: v.stock,
        stockAfter: v.stock,
        reason: 'seed' as const,
        note: 'Opening stock (demo seed)',
        createdAt: new Date(p.createdAt),
      })),
    skipDuplicates: true,
  });

  // Imported reviews: no user / order item (Q1); author name and verified flag from the mock.
  await tx.review.createMany({
    data: reviews.map((r) => ({
      id: r.id,
      productId: r.productId,
      authorName: r.authorName,
      rating: r.rating,
      title: r.title,
      body: r.body,
      images: json(r.images),
      isVerifiedPurchase: r.isVerifiedPurchase,
      status: r.status,
      createdAt: new Date(r.createdAt),
      updatedAt: new Date(r.createdAt),
    })),
    skipDuplicates: true,
  });
}

async function seedMarketing(tx: Prisma.TransactionClient) {
  await tx.coupon.createMany({
    data: coupons.map((c) => ({
      id: c.id,
      code: c.code,
      description: c.description,
      type: c.type,
      value: c.value,
      minOrderAmount: c.minOrderAmount,
      maxDiscount: c.maxDiscount,
      startsAt: new Date(c.startsAt),
      endsAt: c.endsAt ? new Date(c.endsAt) : null,
      usageLimit: c.usageLimit,
      usedCount: c.usedCount,
      isActive: c.isActive,
    })),
    skipDuplicates: true,
  });

  await tx.banner.createMany({
    data: banners.map((b) => ({
      id: b.id,
      title: b.title,
      subtitle: b.subtitle,
      image: json(b.image),
      mobileImage: optionalJson(b.mobileImage),
      href: b.href,
      ctaLabel: b.ctaLabel,
      placement: b.placement,
      position: b.position,
      startsAt: b.startsAt ? new Date(b.startsAt) : null,
      endsAt: b.endsAt ? new Date(b.endsAt) : null,
      isActive: b.isActive,
    })),
    skipDuplicates: true,
  });
  await tx.flashSale.createMany({
    data: [
      {
        id: flashSale.id,
        title: flashSale.title,
        startsAt: new Date(flashSale.startsAt),
        endsAt: new Date(flashSale.endsAt),
      },
    ],
    skipDuplicates: true,
  });
  await tx.flashSaleProduct.createMany({
    data: flashSale.productIds.map((productId, position) => ({
      flashSaleId: flashSale.id,
      productId,
      position,
    })),
    skipDuplicates: true,
  });

  await tx.blogCategory.createMany({
    data: blogCategories.map((c, position) => ({
      id: c.id,
      slug: c.slug,
      name: c.name,
      description: c.description,
      position,
    })),
    skipDuplicates: true,
  });
  await tx.blogPost.createMany({
    data: blogPosts.map((p) => ({
      id: p.id,
      slug: p.slug,
      title: p.title,
      excerpt: p.excerpt,
      cover: json(p.cover),
      categoryId: p.category.id,
      authorName: p.author.name,
      authorTitle: p.author.title,
      authorAvatar: optionalJson(p.author.avatar),
      // Stored sanitized, like an admin save (the mock includes a sanitizer test post).
      contentHtml: sanitizeContentHtml(p.contentHtml, null).html,
      tags: p.tags,
      readingMinutes: p.readingMinutes,
      status: 'published' as const,
      publishedAt: new Date(p.publishedAt),
      seoTitle: p.seo?.title,
      seoDescription: p.seo?.description,
      createdAt: new Date(p.publishedAt),
      updatedAt: new Date(p.updatedAt),
    })),
    skipDuplicates: true,
  });
  await tx.blogPostProduct.createMany({
    data: blogPosts.flatMap((p) =>
      p.productIds.map((productId, position) => ({ postId: p.id, productId, position })),
    ),
    skipDuplicates: true,
  });

  await tx.page.createMany({
    data: Object.values(pages).map((page) => {
      const updated = new Date(page.updatedAt ?? siteConfig.legal.policiesUpdatedAt);
      return {
        id: mockId(`page:${page.path}`),
        slug: page.path.replace(/^\//, ''),
        title: page.title,
        contentHtml: blocksToHtml(page.blocks, page.intro),
        status: 'published' as const,
        publishedAt: updated,
        seoDescription: page.description,
        createdAt: updated,
        updatedAt: updated,
      };
    }),
    skipDuplicates: true,
  });
  await tx.faq.createMany({
    // One running position across all groups: GET /faqs orders groups by their first item.
    data: faqCategories
      .flatMap((group) => group.items.map((item) => ({ group: group.title, item })))
      .map(({ group, item }, position) => ({
        id: mockId(`faq:${item.id}`),
        group,
        question: item.question,
        // Keeps the frontend's inline markers (**bold**, [label](href)).
        answer: item.answer,
        position,
      })),
    skipDuplicates: true,
  });
}

async function seedPeople(
  tx: Prisma.TransactionClient,
  hashes: { customer: string; admin: string },
) {
  const now = new Date();
  await tx.user.createMany({
    data: [
      {
        id: DEMO_USER_ID,
        name: DEMO_USER.name,
        phone: DEMO_USER.phone,
        email: DEMO_USER.email,
        passwordHash: hashes.customer,
        phoneVerifiedAt: now,
      },
    ],
    skipDuplicates: true,
  });

  const roles = new Map((await tx.role.findMany()).map((r) => [r.code, r.id]));
  await tx.adminUser.createMany({
    data: DEMO_ADMINS.map((a) => ({
      id: mockId(`admin:${a.email}`),
      email: a.email,
      name: a.name,
      passwordHash: hashes.admin,
      roleId: roles.get(a.role)!,
    })),
    skipDuplicates: true,
  });
}

/**
 * Demo orders (mock PS-250101..105), linked to the demo customer (Q4). Money split: the mock's
 * free shipping becomes shipping_fee = zone fee + shipping_discount = the same amount.
 */
async function seedOrders(tx: Prisma.TransactionClient) {
  const zoneFee = siteConfig.shipping.zones.inside_dhaka.charge;
  for (const order of demoOrders) {
    if (await tx.order.findUnique({ where: { id: order.id }, select: { id: true } })) continue;
    const at = (status: string) => order.statusHistory.find((e) => e.status === status)?.at;
    const lastAt = order.statusHistory.at(-1)!.at;
    const shippingDiscount = order.shippingFee === 0 ? zoneFee : 0;

    await tx.order.create({
      data: {
        id: order.id,
        orderNumber: order.orderNumber,
        userId: DEMO_USER_ID,
        phone: order.shippingAddress.phone,
        email: order.email,
        status: order.status,
        paymentMethod: order.paymentMethod,
        paymentStatus: order.paymentStatus,
        subtotal: order.subtotal,
        itemDiscount: order.discount,
        shippingFee: zoneFee,
        shippingDiscount,
        total: order.total,
        shippingZone: 'inside_dhaka',
        shippingAddress: json(order.shippingAddress),
        customerNote: order.customerNote,
        courierName: order.courier?.name,
        trackingNumber: order.courier?.trackingNumber,
        trackingUrl: order.courier?.trackingUrl,
        phoneVerified: true,
        cancelledReason: order.status === 'cancelled' ? 'Cancelled by the customer (demo)' : null,
        cancelledAt: order.status === 'cancelled' ? new Date(lastAt) : null,
        deliveredAt: at('delivered') ? new Date(at('delivered')!) : null,
        ...(order.status === 'returned'
          ? { returnReason: 'customer_return', returnedAt: new Date(lastAt) }
          : {}),
        createdAt: new Date(order.createdAt),
        updatedAt: new Date(order.updatedAt),
        items: {
          create: order.items.map((item) => ({
            id: item.id,
            productId: item.productId,
            variantId: item.variantId,
            productSlug: item.productSlug,
            name: item.name,
            variantName: item.variantName,
            sku: item.sku,
            image: optionalJson(item.image),
            unitPrice: item.unitPrice,
            quantity: item.quantity,
            lineTotal: item.lineTotal,
            createdAt: new Date(order.createdAt),
          })),
        },
        statusEvents: {
          create: order.statusHistory.map((event, index) => ({
            id: mockId(`order-event:${order.orderNumber}:${index}`),
            status: event.status,
            note: event.note,
            actorType: event.status === 'pending' ? ('customer' as const) : ('admin' as const),
            createdAt: new Date(event.at),
          })),
        },
      },
    });

    if (order.paymentMethod !== 'cod' && order.paymentStatus === 'paid') {
      await tx.payment.create({
        data: {
          id: mockId(`payment:${order.orderNumber}`),
          orderId: order.id,
          method: order.paymentMethod,
          gateway: 'mock',
          sessionId: `demo-session-${order.orderNumber}`,
          amount: order.total,
          status: 'paid',
          gatewayTxnId: `DEMO-TXN-${order.orderNumber}`,
          paidAt: new Date(order.createdAt),
          createdAt: new Date(order.createdAt),
        },
      });
    }
    if (order.paymentStatus === 'refunded') {
      await tx.refund.create({
        data: {
          id: mockId(`refund:${order.orderNumber}`),
          orderId: order.id,
          amount: order.subtotal,
          method: 'bkash',
          status: 'processed',
          reference: `DEMO-REFUND-${order.orderNumber}`,
          reason: 'Returned by the customer (demo)',
          processedAt: new Date(lastAt),
          createdAt: new Date(lastAt),
        },
      });
    }
  }
}

export async function seedDemo(prisma: PrismaClient): Promise<Record<string, number>> {
  await seedBase(prisma);
  // Hash outside the transaction (argon2id is deliberately slow).
  const hashes = {
    customer: await hash(DEMO_USER.password),
    admin: await hash(DEMO_ADMIN_PASSWORD),
  };
  await prisma.$transaction(
    async (tx) => {
      await seedCatalog(tx);
      await seedMarketing(tx);
      await seedPeople(tx, hashes);
      await seedOrders(tx);
      // Same writer the services use: denormalized product columns from variants and reviews.
      await recomputeProductAggregates(tx);
    },
    { timeout: 120_000, maxWait: 10_000 },
  );

  return {
    categories: await prisma.category.count(),
    attributes: await prisma.attribute.count(),
    brands: await prisma.brand.count(),
    products: await prisma.product.count(),
    variants: await prisma.productVariant.count(),
    productImages: await prisma.productImage.count(),
    reviews: await prisma.review.count(),
    coupons: await prisma.coupon.count(),
    banners: await prisma.banner.count(),
    blogPosts: await prisma.blogPost.count(),
    pages: await prisma.page.count(),
    faqs: await prisma.faq.count(),
    customers: await prisma.user.count(),
    orders: await prisma.order.count(),
    admins: await prisma.adminUser.count(),
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    assertNotProduction(process.env.NODE_ENV);
    const url = databaseUrl();
    assertLocalDatabase(url, process.argv.includes('--force'));
    const prisma = createSeedClient(url);
    await runSeed('seed:demo', async () => {
      const counts = await seedDemo(prisma);
      process.stdout.write(
        `Demo logins (development only):\n` +
          `  customer  ${DEMO_USER.email} / ${DEMO_USER.password}  (phone ${DEMO_USER.phone})\n` +
          DEMO_ADMINS.map(
            (a) => `  ${a.role.padEnd(13)} ${a.email} / ${DEMO_ADMIN_PASSWORD}\n`,
          ).join(''),
      );
      return counts;
    });
    await prisma.$disconnect();
  } catch (error) {
    process.stderr.write(`seed:demo: REFUSED — ${(error as Error).message}\n`);
    process.exitCode = 1;
  }
}
