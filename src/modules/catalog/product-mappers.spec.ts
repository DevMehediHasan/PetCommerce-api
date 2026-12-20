import { describe, expect, it } from 'vitest';

import type { Attribute } from '../../contract/types/index.js';
import {
  DAY_MS,
  discountPercent,
  isNewProduct,
  specifications,
  toAttributeValues,
  toListItem,
} from './product-mappers.js';

const weight: Attribute = {
  id: 'w',
  code: 'weight',
  name: 'Weight',
  type: 'number',
  unit: 'kg',
  options: [],
};
const stage: Attribute = {
  id: 's',
  code: 'lifeStage',
  name: 'Life Stage',
  type: 'multiselect',
  options: [
    { id: 's1', value: 'baby', label: 'Puppy', position: 0 },
    { id: 's2', value: 'adult', label: 'Adult', position: 1 },
  ],
};
const row = (attributeId: string, extra: Partial<Record<string, unknown>>) => ({
  attributeId,
  optionId: null,
  valueText: null,
  valueNumber: null,
  valueBool: null,
  ...extra,
});

describe('discountPercent (frontend money.ts)', () => {
  it('floors the percentage; 0 without a real discount', () => {
    expect(discountPercent(75_000, 100_000)).toBe(25);
    expect(discountPercent(66_667, 100_000)).toBe(33);
    expect(discountPercent(100_000, 100_000)).toBe(0);
    expect(discountPercent(100_000, 90_000)).toBe(0);
    expect(discountPercent(100_000, null)).toBe(0);
  });
});

describe('isNewProduct', () => {
  const now = new Date('2026-12-01T06:00:00.000Z');
  it('is inclusive of the last day', () => {
    expect(isNewProduct(new Date(now.getTime() - 30 * DAY_MS), now, 30)).toBe(true);
    expect(isNewProduct(new Date(now.getTime() - 30 * DAY_MS - 1), now, 30)).toBe(false);
  });
});

describe('toAttributeValues', () => {
  it('groups options in option order and converts scalars', () => {
    const rows = [
      row('s', { optionId: 's2' }),
      row('w', { valueNumber: { toString: () => '1.500' } }),
      row('s', { optionId: 's1' }),
    ];
    expect(toAttributeValues(rows, [stage, weight])).toEqual([
      { attributeId: 's', optionIds: ['s1', 's2'] },
      { attributeId: 'w', value: 1.5 },
    ]);
  });
});

describe('specifications', () => {
  it('lists Brand, specs with units, then the variant options', () => {
    expect(
      specifications({
        brandName: 'Acme',
        attributes: [
          { attributeId: 's', optionIds: ['s1', 's2'] },
          { attributeId: 'w', value: 2 },
        ],
        attributeById: new Map([
          ['s', stage],
          ['w', weight],
        ]),
        variantNames: ['1 kg', '3 kg'],
      }),
    ).toEqual([
      { label: 'Brand', value: 'Acme' },
      { label: 'Life Stage', value: 'Puppy, Adult' },
      { label: 'Weight', value: '2 kg' },
      { label: 'Available options', value: '1 kg, 3 kg' },
    ]);
  });

  it('omits the options line for a single variant', () => {
    expect(
      specifications({
        brandName: null,
        attributes: [],
        attributeById: new Map(),
        variantNames: ['x'],
      }),
    ).toEqual([]);
  });
});

describe('toListItem', () => {
  it('builds the card shape and drops internal image fields', () => {
    const item = toListItem(
      {
        id: 'p',
        slug: 'p',
        name: 'P',
        listing_price: 75_000,
        listing_compare_at_price: 100_000,
        rating_average: 4.5,
        rating_count: 2,
        in_stock: true,
        created_at: new Date('2026-11-30T00:00:00.000Z'),
        default_variant_id: 'v',
        variant_count: 2,
        brand_id: null,
        brand_slug: null,
        brand_name: null,
        images: [{ url: 'u', alt: 'a', width: 1, height: 1, mediaId: 'secret' }],
      },
      new Date('2026-12-01T00:00:00.000Z'),
      30,
    );
    expect(item).toMatchObject({
      image: { url: 'u', alt: 'a', width: 1, height: 1 },
      secondaryImage: null,
      brand: null,
      discountPercent: 25,
      isNew: true,
    });
    expect(JSON.stringify(item)).not.toContain('mediaId');
  });
});
