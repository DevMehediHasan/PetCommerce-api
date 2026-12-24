import { z } from 'zod';

import type { AttributeValue } from '../../../contract/types/index.js';
import { uuidItem } from '../../../core/http/query-params.js';
import { Prisma } from '../../../generated/prisma/client.js';
import { fieldError, type Tx } from './admin-catalog.shared.js';

/** Same shape as the contract's AttributeValue (optionIds for option types, value otherwise). */
export const attributeValueSchema = z.strictObject({
  attributeId: uuidItem,
  optionIds: z.array(uuidItem).min(1).max(50).optional(),
  value: z.union([z.string().trim().min(1).max(200), z.number().finite(), z.boolean()]).optional(),
});
export const attributeValuesSchema = z
  .array(attributeValueSchema)
  .max(50)
  .refine((list) => new Set(list.map((a) => a.attributeId)).size === list.length, {
    error: 'An attribute is listed twice',
  });
export type AttributeValueInput = z.output<typeof attributeValueSchema>;

export interface ValueRow {
  attributeId: string;
  optionId: string | null;
  valueText: string | null;
  valueNumber: Prisma.Decimal | null;
  valueBool: boolean | null;
}

/**
 * Checks values against their attribute definitions and returns the DB rows (one per option,
 * or one scalar row). `axis` (variant axis values): exactly one option or one value.
 */
export async function toValueRows(
  tx: Tx,
  field: string,
  values: readonly AttributeValueInput[],
  options: { axis?: boolean } = {},
): Promise<ValueRow[]> {
  if (!values.length) return [];
  const attributes = await tx.attribute.findMany({
    where: { id: { in: values.map((v) => v.attributeId) } },
    include: { options: { select: { id: true } } },
  });
  const byId = new Map(attributes.map((a) => [a.id, a]));
  const rows: ValueRow[] = [];
  for (const [index, input] of values.entries()) {
    const path = `${field}.${index}`;
    const attribute = byId.get(input.attributeId);
    if (!attribute) throw fieldError(`${path}.attributeId`, 'Unknown attribute');
    const scalar = { valueText: null, valueNumber: null, valueBool: null };
    if (
      attribute.type === 'select' ||
      attribute.type === 'color' ||
      attribute.type === 'multiselect'
    ) {
      const ids = input.optionIds ?? [];
      const single = options.axis || attribute.type !== 'multiselect';
      if (!ids.length || input.value !== undefined || (single && ids.length !== 1)) {
        throw fieldError(`${path}.optionIds`, single ? 'Choose one option' : 'Choose options');
      }
      const known = new Set(attribute.options.map((o) => o.id));
      if (ids.some((id) => !known.has(id)) || new Set(ids).size !== ids.length) {
        throw fieldError(`${path}.optionIds`, 'Unknown or repeated option');
      }
      for (const optionId of ids) rows.push({ attributeId: attribute.id, optionId, ...scalar });
      continue;
    }
    if (input.optionIds !== undefined || input.value === undefined) {
      throw fieldError(`${path}.value`, 'Enter a value');
    }
    const value = input.value;
    if (attribute.type === 'number') {
      if (typeof value !== 'number' || Math.abs(value) >= 1e9) {
        throw fieldError(`${path}.value`, 'Enter a number');
      }
      rows.push({
        attributeId: attribute.id,
        optionId: null,
        ...scalar,
        valueNumber: new Prisma.Decimal(value.toFixed(3)),
      });
    } else if (attribute.type === 'boolean') {
      if (typeof value !== 'boolean') throw fieldError(`${path}.value`, 'Enter yes or no');
      rows.push({ attributeId: attribute.id, optionId: null, ...scalar, valueBool: value });
    } else {
      if (typeof value !== 'string') throw fieldError(`${path}.value`, 'Enter text');
      rows.push({ attributeId: attribute.id, optionId: null, ...scalar, valueText: value });
    }
  }
  return rows;
}

/** DB rows → AttributeValue[] (input order of attributes kept by attribute id order). */
export function toAttributeValues(
  rows: ReadonlyArray<{
    attributeId: string;
    optionId: string | null;
    valueText: string | null;
    valueNumber: Prisma.Decimal | null;
    valueBool: boolean | null;
  }>,
): AttributeValue[] {
  const map = new Map<string, AttributeValue>();
  for (const row of rows) {
    const current = map.get(row.attributeId) ?? { attributeId: row.attributeId };
    if (row.optionId) current.optionIds = [...(current.optionIds ?? []), row.optionId];
    else if (row.valueNumber !== null) current.value = Number(row.valueNumber);
    else if (row.valueBool !== null) current.value = row.valueBool;
    else if (row.valueText !== null) current.value = row.valueText;
    map.set(row.attributeId, current);
  }
  return [...map.values()];
}
