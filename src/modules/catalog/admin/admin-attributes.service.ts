import { Injectable } from '@nestjs/common';
import { z } from 'zod';

import { AppException } from '../../../core/errors/app-exception.js';
import { ErrorCode } from '../../../core/errors/error-codes.js';
import { uuidItem } from '../../../core/http/query-params.js';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import type { AttributeType, Prisma } from '../../../generated/prisma/client.js';
import { type AuditActor, AuditService } from '../../audit-log/audit.service.js';
import { cacheTags, isValidCacheTag } from '../../revalidation/cache-tags.js';
import { enqueueRevalidation } from '../../revalidation/revalidation-outbox.js';
import { RevalidationService } from '../../revalidation/revalidation.service.js';
import {
  fieldError,
  isUniqueViolation,
  notFound,
  optionalText,
  type Tx,
  versionConflict,
  versionSchema,
} from './admin-catalog.shared.js';

const OPTION_TYPES: readonly AttributeType[] = ['select', 'multiselect', 'color'];

const optionSchema = z.object({
  id: uuidItem.optional(),
  /** URL filter value: immutable once created. */
  value: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .regex(/^[a-z0-9]+(?:[-.][a-z0-9]+)*$/, 'Use lowercase letters, digits, "-" and "."'),
  label: z.string().trim().min(1, 'Label is required').max(80),
  colorHex: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/, 'Use #RRGGBB')
    .nullable()
    .optional(),
  position: z.int().min(0).max(10_000).optional(),
});

const optionsSchema = z
  .array(optionSchema)
  .max(200)
  .refine((list) => new Set(list.map((o) => o.value)).size === list.length, {
    error: 'An option value is listed twice',
  });

export const createAttributeSchema = z.object({
  /** Filter key in URLs ("lifeStage"): immutable once created. */
  code: z
    .string()
    .trim()
    .regex(/^[a-z][a-zA-Z0-9]{0,39}$/, 'Start with a lowercase letter; letters and digits only'),
  name: z.string().trim().min(1, 'Name is required').max(80),
  type: z.enum(['select', 'multiselect', 'number', 'text', 'boolean', 'color']),
  unit: optionalText(20),
  position: z.int().min(0).max(10_000).optional(),
  options: optionsSchema.optional(),
});

export const updateAttributeSchema = z.object({
  version: versionSchema,
  name: z.string().trim().min(1, 'Name is required').max(80).optional(),
  unit: optionalText(20),
  position: z.int().min(0).max(10_000).optional(),
  /** The full option list: listed ids are updated, new ones created, missing ones removed. */
  options: optionsSchema.optional(),
});

export interface AdminAttributeView {
  id: string;
  code: string;
  name: string;
  type: AttributeType;
  unit: string | null;
  position: number;
  version: number;
  options: Array<{
    id: string;
    value: string;
    label: string;
    colorHex: string | null;
    position: number;
  }>;
  usage: { products: number; variants: number; categories: number };
}

const include = {
  options: { orderBy: [{ position: 'asc' }, { value: 'asc' }] },
  _count: { select: { productValues: true, variantValues: true, categories: true } },
} satisfies Prisma.AttributeInclude;
type Row = Prisma.AttributeGetPayload<{ include: typeof include }>;

function toView(row: Row): AdminAttributeView {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    type: row.type,
    unit: row.unit,
    position: row.position,
    version: row.version,
    options: row.options.map((o) => ({
      id: o.id,
      value: o.value,
      label: o.label,
      colorHex: o.colorHex,
      position: o.position,
    })),
    usage: {
      products: row._count.productValues,
      variants: row._count.variantValues,
      categories: row._count.categories,
    },
  };
}

const auditView = (row: Row | AdminAttributeView) => ({
  code: row.code,
  name: row.name,
  type: row.type,
  unit: row.unit,
  position: row.position,
  version: row.version,
  options: row.options.map((o) => ({ value: o.value, label: o.label, colorHex: o.colorHex })),
});

const inUse = (message: string, details: Record<string, unknown>) =>
  new AppException(409, ErrorCode.ATTRIBUTE_IN_USE, message, details);

/**
 * Attribute definitions and their options (filters, specs, variant axes). code, type and option
 * values are URL/filter keys and never change; names, units, labels, colours and order do.
 * Removing an option or an attribute that a product, variant or category uses → 409.
 */
@Injectable()
export class AdminAttributesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly revalidation: RevalidationService,
  ) {}

  async list(): Promise<AdminAttributeView[]> {
    const rows = await this.prisma.attribute.findMany({
      include,
      orderBy: [{ position: 'asc' }, { code: 'asc' }],
    });
    return rows.map(toView);
  }

  async get(id: string): Promise<AdminAttributeView> {
    const row = await this.prisma.attribute.findUnique({ where: { id }, include });
    if (!row) throw notFound('Attribute');
    return toView(row);
  }

  async create(actor: AuditActor, input: z.output<typeof createAttributeSchema>) {
    const options = input.options ?? [];
    if (options.length && !OPTION_TYPES.includes(input.type)) {
      throw fieldError('options', 'Only select, multiselect and color attributes have options');
    }
    if (options.some((o) => o.id)) throw fieldError('options', 'New options have no id');
    if (input.type !== 'color' && options.some((o) => o.colorHex)) {
      throw fieldError('options', 'Only color attributes have colours');
    }
    const id = await this.write(async (tx) => {
      const row = await tx.attribute.create({
        data: {
          code: input.code,
          name: input.name,
          type: input.type,
          unit: input.unit ?? null,
          position: input.position ?? 0,
          options: {
            create: options.map((o, index) => ({
              value: o.value,
              label: o.label,
              colorHex: o.colorHex ?? null,
              position: o.position ?? index,
            })),
          },
        },
        include,
      });
      await enqueueRevalidation(tx, [cacheTags.categories, cacheTags.products]);
      await this.audit.record(tx, actor, {
        action: 'attribute.created',
        entityType: 'attribute',
        entityId: row.id,
        after: auditView(row),
      });
      return row.id;
    });
    return this.get(id);
  }

  async update(actor: AuditActor, id: string, input: z.output<typeof updateAttributeSchema>) {
    await this.write(async (tx) => {
      const current = await tx.attribute.findUnique({ where: { id }, include });
      if (!current) throw notFound('Attribute');
      // Conditional bump: the version check and the row lock in one statement.
      const bumped = await tx.attribute.updateMany({
        where: { id, version: input.version },
        data: {
          version: { increment: 1 },
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.unit !== undefined ? { unit: input.unit } : {}),
          ...(input.position !== undefined ? { position: input.position } : {}),
        },
      });
      if (!bumped.count) throw versionConflict(current.version);
      if (input.options) await this.replaceOptions(tx, current, input.options);

      const updated = await tx.attribute.findUniqueOrThrow({ where: { id }, include });
      // Labels/names show on product pages (specs) and in every filter.
      const tags = new Set<string>([cacheTags.categories, cacheTags.products]);
      const products = await tx.$queryRaw<Array<{ slug: string }>>`
        SELECT DISTINCT p.slug FROM products p
        WHERE p.status = 'active' AND p.deleted_at IS NULL AND (
          EXISTS (SELECT 1 FROM product_attribute_values v
                  WHERE v.product_id = p.id AND v.attribute_id = ${id}::uuid)
          OR EXISTS (SELECT 1 FROM variant_attribute_values v
                     JOIN product_variants pv ON pv.id = v.variant_id
                     WHERE pv.product_id = p.id AND v.attribute_id = ${id}::uuid))`;
      for (const p of products) tags.add(cacheTags.product(p.slug));
      await enqueueRevalidation(
        tx,
        [...tags].filter((t) => isValidCacheTag(t)),
      );
      await this.audit.record(tx, actor, {
        action: 'attribute.updated',
        entityType: 'attribute',
        entityId: id,
        before: auditView(current),
        after: auditView(updated),
      });
    });
    return this.get(id);
  }

  /** Only an attribute nothing uses (no product/variant value, no category) can be removed. */
  async remove(actor: AuditActor, id: string, version: number): Promise<void> {
    await this.write(async (tx) => {
      const current = await tx.attribute.findUnique({ where: { id }, include });
      if (!current) throw notFound('Attribute');
      const locked = await tx.attribute.updateMany({
        where: { id, version },
        data: { version: { increment: 1 } },
      });
      if (!locked.count) throw versionConflict(current.version);
      const usage = toView(current).usage;
      if (usage.products || usage.variants || usage.categories) {
        throw inUse('Products, variants or categories still use this attribute.', usage);
      }
      await tx.attribute.delete({ where: { id } });
      await enqueueRevalidation(tx, [cacheTags.categories, cacheTags.products]);
      await this.audit.record(tx, actor, {
        action: 'attribute.deleted',
        entityType: 'attribute',
        entityId: id,
        before: auditView(current),
      });
    });
  }

  private async replaceOptions(
    tx: Tx,
    current: Row,
    list: z.output<typeof optionsSchema>,
  ): Promise<void> {
    if (list.length && !OPTION_TYPES.includes(current.type)) {
      throw fieldError('options', 'Only select, multiselect and color attributes have options');
    }
    if (current.type !== 'color' && list.some((o) => o.colorHex)) {
      throw fieldError('options', 'Only color attributes have colours');
    }
    const byId = new Map(current.options.map((o) => [o.id, o]));
    for (const [index, option] of list.entries()) {
      if (!option.id) continue;
      const existing = byId.get(option.id);
      if (!existing) throw fieldError(`options.${index}.id`, 'Unknown option');
      if (existing.value !== option.value) {
        throw fieldError(`options.${index}.value`, 'An option value cannot change (used in URLs)');
      }
    }
    const kept = new Set(list.flatMap((o) => (o.id ? [o.id] : [])));
    const removed = current.options.filter((o) => !kept.has(o.id)).map((o) => o.id);
    if (removed.length) {
      const [products, variants] = await Promise.all([
        tx.productAttributeValue.count({ where: { optionId: { in: removed } } }),
        tx.variantAttributeValue.count({ where: { optionId: { in: removed } } }),
      ]);
      if (products || variants) {
        throw inUse('A removed option is still used by products or variants.', {
          products,
          variants,
        });
      }
      await tx.attributeOption.deleteMany({ where: { id: { in: removed } } });
    }
    for (const [index, option] of list.entries()) {
      const data = {
        label: option.label,
        colorHex: option.colorHex ?? null,
        position: option.position ?? index,
      };
      if (option.id) {
        await tx.attributeOption.update({ where: { id: option.id }, data });
      } else {
        await tx.attributeOption.create({
          data: { ...data, attributeId: current.id, value: option.value },
        });
      }
    }
  }

  private async write<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    let result: T;
    try {
      result = await this.prisma.$transaction(fn, { timeout: 30_000 });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new AppException(
          409,
          ErrorCode.ATTRIBUTE_CODE_TAKEN,
          'This attribute code or option value already exists.',
        );
      }
      throw error;
    }
    await this.revalidation.kick();
    return result;
  }
}
