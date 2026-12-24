import { Injectable } from '@nestjs/common';
import { z } from 'zod';

import type { Paginated } from '../../../contract/types/index.js';
import { imageAsset } from '../../../contract/mappers.js';
import { AppException } from '../../../core/errors/app-exception.js';
import { ErrorCode } from '../../../core/errors/error-codes.js';
import { type PageRequest, paginated } from '../../../core/http/pagination.js';
import { uuidItem } from '../../../core/http/query-params.js';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import { type Clock, InjectClock } from '../../../core/time/clock.js';
import { Prisma } from '../../../generated/prisma/client.js';
import type { AdminPrincipal } from '../../admin/admin-session.service.js';
import { type AuditActor, AuditService } from '../../audit-log/audit.service.js';
import { enqueueRevalidation } from '../../revalidation/revalidation-outbox.js';
import { RevalidationService } from '../../revalidation/revalidation.service.js';
import { recomputeProductAggregates } from '../product-aggregates.js';
import { fieldError, notFound, type Tx, versionSchema } from './admin-catalog.shared.js';
import {
  bumpProductVersion,
  type LockedProduct,
  lockVariants,
  productPageTags,
  requirePermission,
} from './admin-products.shared.js';
import { AdminProductsService, type AdminProductView } from './admin-products.service.js';
import { attributeValuesSchema, toAttributeValues, toValueRows } from './attribute-values.js';

/** Integer poisha, > 0 (৳10,000,000 at most). */
const money = z
  .int({ error: 'Use whole poisha (integer)' })
  .min(1, 'Must be more than 0')
  .max(1_000_000_000, 'Too large');

const variantImageSchema = z.strictObject({ productImageId: uuidItem }).nullable();

const skuSchema = z
  .string()
  .trim()
  .min(1, 'SKU is required')
  .max(64)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'Letters, digits, ".", "_" and "-"');

/** Strict: `stock` is never accepted here (stock-adjustments endpoint only). */
export const createVariantSchema = z.strictObject({
  version: versionSchema,
  sku: skuSchema,
  name: z.string().trim().min(1, 'Name is required').max(100),
  price: money,
  compareAtPrice: money.nullable().optional(),
  /** Initial stock: needs inventory.adjust when > 0 (ledger reason "restock"). */
  initialStock: z.int().min(0).max(1_000_000).optional(),
  lowStockThreshold: z.int().min(0).max(1_000_000).nullable().optional(),
  image: variantImageSchema.optional(),
  isDefault: z.boolean().optional(),
  position: z.int().min(0).max(10_000).optional(),
  attributes: attributeValuesSchema.optional(),
});

export const updateVariantSchema = z.strictObject({
  version: versionSchema,
  sku: skuSchema.optional(),
  name: z.string().trim().min(1).max(100).optional(),
  price: money.optional(),
  compareAtPrice: money.nullable().optional(),
  lowStockThreshold: z.int().min(0).max(1_000_000).nullable().optional(),
  image: variantImageSchema.optional(),
  /** Only `true`: makes this the default (the previous default is cleared). */
  isDefault: z.literal(true).optional(),
  position: z.int().min(0).max(10_000).optional(),
  attributes: attributeValuesSchema.optional(),
});

export const stockAdjustmentSchema = z.strictObject({
  delta: z
    .int()
    .min(-1_000_000)
    .max(1_000_000)
    .refine((v) => v !== 0, 'Must not be 0'),
  reason: z.enum(['restock', 'damaged', 'lost', 'correction']),
  note: z.string().trim().min(1, 'A note is required').max(500),
  /** The stock the admin saw; a different current stock → 409 STOCK_CHANGED. */
  expectedStock: z.int().min(0).optional(),
});

export interface MovementView {
  id: string;
  delta: number;
  stockAfter: number;
  reason: string;
  order: { id: string; orderNumber: string } | null;
  admin: { id: string; name: string } | null;
  note: string | null;
  createdAt: string;
}

/**
 * Variants and stock. Lock order as orders (order-locks.ts): the product's variants (id ASC),
 * then the product row (version bump / aggregates). Prices need products.pricing; stock is
 * changed only through stock adjustments (inventory.adjust) and the ledger.
 */
@Injectable()
export class AdminVariantsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly products: AdminProductsService,
    private readonly audit: AuditService,
    private readonly revalidation: RevalidationService,
    @InjectClock() private readonly clock: Clock,
  ) {}

  async create(
    admin: AdminPrincipal,
    actor: AuditActor,
    productId: string,
    input: z.output<typeof createVariantSchema>,
  ): Promise<AdminProductView> {
    requirePermission(admin.permissions, 'products.pricing', 'set prices');
    const initialStock = input.initialStock ?? 0;
    if (initialStock > 0) {
      requirePermission(admin.permissions, 'inventory.adjust', 'set stock');
    }
    assertCompareAt(input.price, input.compareAtPrice ?? null);
    await this.write(async (tx) => {
      await lockVariants(tx, productId);
      const now = this.clock.now();
      const product = await bumpProductVersion(tx, productId, input.version, now);
      await this.assertSkuFree(tx, input.sku, null);
      const live = await tx.productVariant.count({ where: { productId, deletedAt: null } });
      const isDefault = input.isDefault === true || live === 0;
      if (isDefault) await this.clearDefault(tx, productId, now);
      const image = await this.variantImage(tx, productId, input.image ?? null);
      const rows = await toValueRows(tx, 'attributes', input.attributes ?? [], { axis: true });
      const variant = await tx.productVariant.create({
        data: {
          productId,
          sku: input.sku,
          name: input.name,
          price: input.price,
          compareAtPrice: input.compareAtPrice ?? null,
          stock: initialStock,
          lowStockThreshold: input.lowStockThreshold ?? null,
          image: image ?? undefined,
          isDefault,
          position: input.position ?? live,
          createdAt: now,
          updatedAt: now,
        },
      });
      if (rows.length) {
        await tx.variantAttributeValue.createMany({
          data: rows.map((r) => ({ ...r, variantId: variant.id })),
        });
      }
      if (initialStock > 0) {
        await tx.inventoryMovement.create({
          data: {
            variantId: variant.id,
            delta: initialStock,
            stockAfter: initialStock,
            reason: 'restock',
            adminUserId: admin.adminId,
            note: 'Initial stock',
            createdAt: now,
          },
        });
      }
      await recomputeProductAggregates(tx, [productId]);
      await this.revalidateIfLive(tx, product);
      await this.audit.record(tx, actor, {
        action: 'variant.created',
        entityType: 'variant',
        entityId: variant.id,
        after: {
          productId,
          sku: variant.sku,
          name: variant.name,
          price: variant.price,
          compareAtPrice: variant.compareAtPrice,
          stock: variant.stock,
          isDefault,
          attributes: input.attributes ?? [],
        },
      });
    });
    return this.products.get(productId);
  }

  async update(
    admin: AdminPrincipal,
    actor: AuditActor,
    variantId: string,
    input: z.output<typeof updateVariantSchema>,
  ): Promise<AdminProductView> {
    if (input.price !== undefined || input.compareAtPrice !== undefined) {
      requirePermission(admin.permissions, 'products.pricing', 'change prices');
    }
    const productId = await this.productOf(variantId);
    await this.write(async (tx) => {
      await lockVariants(tx, productId);
      const now = this.clock.now();
      const product = await bumpProductVersion(tx, productId, input.version, now);
      const before = await tx.productVariant.findFirst({
        where: { id: variantId, deletedAt: null },
        include: { attributeValues: true },
      });
      if (!before) throw notFound('Variant');
      const price = input.price ?? before.price;
      const compareAt =
        input.compareAtPrice !== undefined ? input.compareAtPrice : before.compareAtPrice;
      assertCompareAt(price, compareAt);
      if (input.sku !== undefined && input.sku !== before.sku) {
        await this.assertSkuFree(tx, input.sku, variantId);
      }
      if (input.isDefault) await this.clearDefault(tx, productId, now);
      const image =
        input.image !== undefined ? await this.variantImage(tx, productId, input.image) : undefined;
      const updated = await tx.productVariant.update({
        where: { id: variantId },
        data: {
          ...(input.sku !== undefined ? { sku: input.sku } : {}),
          ...(input.name !== undefined ? { name: input.name } : {}),
          price,
          compareAtPrice: compareAt,
          ...(input.lowStockThreshold !== undefined
            ? { lowStockThreshold: input.lowStockThreshold }
            : {}),
          ...(image !== undefined ? { image: image ?? Prisma.DbNull } : {}),
          ...(input.isDefault ? { isDefault: true } : {}),
          ...(input.position !== undefined ? { position: input.position } : {}),
          updatedAt: now,
        },
      });
      if (input.attributes) {
        const rows = await toValueRows(tx, 'attributes', input.attributes, { axis: true });
        await tx.variantAttributeValue.deleteMany({ where: { variantId } });
        if (rows.length) {
          await tx.variantAttributeValue.createMany({
            data: rows.map((r) => ({ ...r, variantId })),
          });
        }
      }
      await recomputeProductAggregates(tx, [productId]);
      await this.revalidateIfLive(tx, product);
      const view = (v: typeof before | typeof updated) => ({
        sku: v.sku,
        name: v.name,
        price: v.price,
        compareAtPrice: v.compareAtPrice,
        lowStockThreshold: v.lowStockThreshold,
        image: imageAsset(v.image)?.url ?? null,
        isDefault: v.isDefault,
        position: v.position,
      });
      await this.audit.record(tx, actor, {
        action: 'variant.updated',
        entityType: 'variant',
        entityId: variantId,
        before: {
          ...view(before),
          ...(input.attributes ? { attributes: toAttributeValues(before.attributeValues) } : {}),
        },
        after: { ...view(updated), ...(input.attributes ? { attributes: input.attributes } : {}) },
      });
    });
    return this.products.get(productId);
  }

  /**
   * Soft delete. Pending orders keep it (cancel/expiry still returns their stock to it); carts
   * and new orders see it as unavailable (CART_CHANGED). The default moves to the next live
   * variant (position, id). The last variant of a published product cannot go (409).
   */
  async remove(actor: AuditActor, variantId: string, version: number): Promise<void> {
    const productId = await this.productOf(variantId);
    await this.write(async (tx) => {
      await lockVariants(tx, productId);
      const now = this.clock.now();
      const product = await bumpProductVersion(tx, productId, version, now);
      const variant = await tx.productVariant.findFirst({
        where: { id: variantId, deletedAt: null },
      });
      if (!variant) throw notFound('Variant');
      const others = await tx.productVariant.findMany({
        where: { productId, deletedAt: null, id: { not: variantId } },
        orderBy: [{ position: 'asc' }, { id: 'asc' }],
      });
      if (product.status === 'active' && !others.length) {
        throw new AppException(
          409,
          ErrorCode.LAST_VARIANT,
          'A published product needs at least one variant. Unpublish or archive it first.',
        );
      }
      await tx.productVariant.update({
        where: { id: variantId },
        data: { deletedAt: now, isDefault: false, updatedAt: now },
      });
      let newDefault: string | null = null;
      if (variant.isDefault && others[0]) {
        newDefault = others[0].id;
        await tx.productVariant.update({
          where: { id: newDefault },
          data: { isDefault: true, updatedAt: now },
        });
      }
      await recomputeProductAggregates(tx, [productId]);
      await this.revalidateIfLive(tx, product);
      await this.audit.record(tx, actor, {
        action: 'variant.deleted',
        entityType: 'variant',
        entityId: variantId,
        before: { sku: variant.sku, isDefault: variant.isDefault, stock: variant.stock },
        after: { deletedAt: now, newDefaultVariantId: newDefault },
      });
    });
  }

  /**
   * Manual stock change with a ledger row. One conditional UPDATE: never below 0, and with
   * expectedStock only if nobody (an order, another admin) changed it since the admin looked.
   * Lock order: variant → product (stock columns; revalidation only if in_stock flips).
   * The product version is NOT bumped (stock is not part of the product form).
   */
  async adjustStock(
    admin: AdminPrincipal,
    actor: AuditActor,
    variantId: string,
    input: z.output<typeof stockAdjustmentSchema>,
  ) {
    const result = await this.write(async (tx) => {
      const now = this.clock.now();
      const expected = input.expectedStock ?? null;
      const [row] = await tx.$queryRaw<Array<{ stock: number; product_id: string }>>`
        UPDATE product_variants SET stock = stock + ${input.delta}, updated_at = ${now}
        WHERE id = ${variantId}::uuid AND deleted_at IS NULL
          AND stock + ${input.delta} >= 0
          AND (${expected}::int IS NULL OR stock = ${expected}::int)
        RETURNING stock, product_id`;
      if (!row) {
        const current = await tx.productVariant.findFirst({
          where: { id: variantId, deletedAt: null },
          select: { stock: true },
        });
        if (!current) throw notFound('Variant');
        if (expected !== null && current.stock !== expected) {
          throw new AppException(
            409,
            ErrorCode.STOCK_CHANGED,
            'The stock changed since you loaded it. Check the new number and try again.',
            { currentStock: current.stock },
          );
        }
        throw new AppException(409, ErrorCode.INSUFFICIENT_STOCK, 'Stock cannot go below 0.', {
          currentStock: current.stock,
        });
      }
      const movement = await tx.inventoryMovement.create({
        data: {
          variantId,
          delta: input.delta,
          stockAfter: row.stock,
          reason: input.reason,
          adminUserId: admin.adminId,
          note: input.note,
          createdAt: now,
        },
      });
      await recomputeProductAggregates(tx, [row.product_id], { only: 'stock' });
      await this.audit.record(tx, actor, {
        action: 'variant.stock_adjusted',
        entityType: 'variant',
        entityId: variantId,
        before: { stock: row.stock - input.delta },
        after: { stock: row.stock, delta: input.delta, reason: input.reason, note: input.note },
      });
      return { variantId, stock: row.stock, movementId: movement.id };
    });
    return result;
  }

  async movements(variantId: string, page: PageRequest): Promise<Paginated<MovementView>> {
    if (!(await this.prisma.productVariant.findUnique({ where: { id: variantId } }))) {
      throw notFound('Variant');
    }
    const [rows, total] = await Promise.all([
      this.prisma.inventoryMovement.findMany({
        where: { variantId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: page.offset,
        take: page.pageSize,
        include: {
          order: { select: { id: true, orderNumber: true } },
          adminUser: { select: { id: true, name: true } },
        },
      }),
      this.prisma.inventoryMovement.count({ where: { variantId } }),
    ]);
    return paginated(
      rows.map((m) => ({
        id: m.id,
        delta: m.delta,
        stockAfter: m.stockAfter,
        reason: m.reason,
        order: m.order,
        admin: m.adminUser,
        note: m.note,
        createdAt: m.createdAt.toISOString(),
      })),
      total,
      page,
    );
  }

  private async productOf(variantId: string): Promise<string> {
    const variant = await this.prisma.productVariant.findFirst({
      where: { id: variantId, deletedAt: null },
      select: { productId: true },
    });
    if (!variant) throw notFound('Variant');
    return variant.productId;
  }

  private async assertSkuFree(tx: Tx, sku: string, ownId: string | null) {
    const other = await tx.productVariant.findFirst({
      where: { sku: { equals: sku, mode: 'insensitive' } },
      select: { id: true },
    });
    if (other && other.id !== ownId) {
      throw new AppException(409, ErrorCode.SKU_TAKEN, `SKU "${sku}" is already used.`, { sku });
    }
  }

  private async clearDefault(tx: Tx, productId: string, now: Date) {
    await tx.productVariant.updateMany({
      where: { productId, isDefault: true },
      data: { isDefault: false, updatedAt: now },
    });
  }

  /** A variant image must be one of the product's gallery images. */
  private async variantImage(tx: Tx, productId: string, input: { productImageId: string } | null) {
    if (!input) return null;
    const image = await tx.productImage.findFirst({
      where: { id: input.productImageId, productId },
    });
    if (!image) throw fieldError('image.productImageId', 'Choose an image from the gallery');
    return {
      url: image.url,
      alt: image.alt,
      width: image.width,
      height: image.height,
      ...(image.mediaId ? { mediaId: image.mediaId } : {}),
    };
  }

  private async revalidateIfLive(tx: Tx, product: LockedProduct) {
    if (product.status !== 'active') return;
    const category = await tx.category.findUniqueOrThrow({ where: { id: product.categoryId } });
    await enqueueRevalidation(tx, productPageTags([product.slug], [category.path]));
  }

  private async write<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    let result: T;
    try {
      result = await this.prisma.$transaction(fn, { maxWait: 10_000, timeout: 30_000 });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new AppException(409, ErrorCode.SKU_TAKEN, 'This SKU is already used.');
      }
      throw error;
    }
    await this.revalidation.kick();
    return result;
  }
}

function assertCompareAt(price: number, compareAt: number | null) {
  if (compareAt !== null && compareAt <= price) {
    throw fieldError('compareAtPrice', 'The compare-at price must be higher than the price');
  }
}
