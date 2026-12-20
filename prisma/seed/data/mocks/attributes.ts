// Copied from the frontend repo (src/mocks/attributes.ts) so the seed reproduces the mock shop exactly.
// Keep in sync by hand when the frontend mocks change. Seed data only — never imported by src/.

import type {
  Attribute,
  AttributeOption,
  AttributeType,
} from '../../../../src/contract/types/index.js';

import { mockId } from './utils.js';

type OptionDef = [value: string, label: string, colorHex?: string];

function attribute(
  code: string,
  name: string,
  type: AttributeType,
  options: OptionDef[],
  unit?: string,
): Attribute {
  return {
    id: mockId(`attribute:${code}`),
    code,
    name,
    type,
    ...(unit ? { unit } : {}),
    options: options.map(([value, label, colorHex], position): AttributeOption => ({
      id: mockId(`attribute:${code}:${value}`),
      value,
      label,
      ...(colorHex ? { colorHex } : {}),
      position,
    })),
  };
}

export const attributes: Attribute[] = [
  attribute('lifeStage', 'Life Stage', 'select', [
    ['baby', 'Puppy / Kitten'],
    ['adult', 'Adult'],
    ['senior', 'Senior'],
    ['all-life-stages', 'All Life Stages'],
  ]),
  attribute('breedSize', 'Breed Size', 'select', [
    ['small', 'Small'],
    ['medium', 'Medium'],
    ['large', 'Large'],
    ['all-sizes', 'All Sizes'],
  ]),
  attribute('flavor', 'Flavor', 'select', [
    ['chicken', 'Chicken'],
    ['beef', 'Beef'],
    ['lamb', 'Lamb'],
    ['fish', 'Ocean Fish'],
    ['tuna', 'Tuna'],
    ['salmon', 'Salmon'],
  ]),
  attribute('weight', 'Weight', 'select', [
    ['20g', '20 g'],
    ['50g', '50 g'],
    ['60g', '60 g'],
    ['80g', '80 g'],
    ['85g', '85 g'],
    ['100g', '100 g'],
    ['110g', '110 g'],
    ['400g', '400 g'],
    ['480g', '480 g'],
    ['500g', '500 g'],
    ['1kg', '1 kg'],
    ['1-1kg', '1.1 kg'],
    ['1-2kg', '1.2 kg'],
    ['1-5kg', '1.5 kg'],
    ['2kg', '2 kg'],
    ['3kg', '3 kg'],
    ['4kg', '4 kg'],
    ['5kg', '5 kg'],
    ['7kg', '7 kg'],
    ['10kg', '10 kg'],
  ]),
  attribute('volume', 'Volume', 'select', [
    ['30ml', '30 ml'],
    ['100ml', '100 ml'],
    ['200ml', '200 ml'],
    ['250ml', '250 ml'],
    ['500ml', '500 ml'],
  ]),
  attribute('packSize', 'Pack Size', 'select', [
    ['30-tablets', '30 Tablets'],
    ['60-tablets', '60 Tablets'],
  ]),
  attribute('size', 'Size', 'select', [
    ['s', 'Small'],
    ['m', 'Medium'],
    ['l', 'Large'],
  ]),
  attribute('color', 'Color', 'color', [
    ['red', 'Red', '#dc2626'],
    ['blue', 'Blue', '#2563eb'],
    ['black', 'Black', '#1c1917'],
    ['pink', 'Pink', '#ec4899'],
    ['green', 'Green', '#16a34a'],
    ['beige', 'Beige', '#d6c7a1'],
    ['white', 'White', '#ffffff'],
    ['grey', 'Grey', '#78716c'],
  ]),
  attribute('material', 'Material', 'select', [
    ['rubber', 'Rubber'],
    ['rope', 'Cotton Rope'],
    ['nylon', 'Nylon'],
    ['plush', 'Plush'],
    ['cardboard', 'Cardboard'],
    ['ceramic', 'Ceramic'],
    ['wood', 'Wood'],
    ['stainless-steel', 'Stainless Steel'],
    ['cotton', 'Cotton'],
  ]),
  attribute('litterType', 'Litter Type', 'select', [
    ['clumping', 'Clumping'],
    ['silica', 'Silica Crystal'],
  ]),
  attribute('birdType', 'Bird Type', 'multiselect', [
    ['budgie', 'Budgie'],
    ['cockatiel', 'Cockatiel'],
    ['lovebird', 'Lovebird'],
    ['finch', 'Finch'],
  ]),
  attribute('fishType', 'Fish Type', 'multiselect', [
    ['tropical', 'Tropical'],
    ['goldfish', 'Goldfish'],
    ['betta', 'Betta'],
  ]),
];

export const attributeByCode = new Map(attributes.map((a) => [a.code, a]));

export function attributeIdOf(code: string): string {
  const attr = attributeByCode.get(code);
  if (!attr) throw new Error(`Unknown mock attribute "${code}"`);
  return attr.id;
}

export function optionIdOf(code: string, value: string): string {
  const option = attributeByCode.get(code)?.options.find((o) => o.value === value);
  if (!option) throw new Error(`Unknown option "${value}" for attribute "${code}"`);
  return option.id;
}
