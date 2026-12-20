// Copied from the frontend repo (src/mocks/categories.ts) so the seed reproduces the mock shop exactly.
// Keep in sync by hand when the frontend mocks change. Seed data only — never imported by src/.

import type { Category, CategoryAttribute } from '../../../../src/contract/types/index.js';

import { attributeIdOf } from './attributes.js';
import { mockId, mockImage } from './utils.js';

/** [attributeCode, isFilterable, isVariantAxis] */
type AttrDef = [code: string, filterable: boolean, axis: boolean];

interface CategoryDef {
  slug: string;
  name: string;
  parent?: string;
  image?: string;
  featured?: boolean;
  /** Offered as a pet type in "My Pets". */
  petType?: boolean;
  description?: string;
  attrs?: AttrDef[];
}

/**
 * 3-level tree. Attributes declared on a category are inherited by its descendants, so filters
 * are generated from data — nothing in the UI knows what a "dog" or "weight" is.
 */
const defs: CategoryDef[] = [
  {
    slug: 'dog',
    petType: true,
    name: 'Dog',
    image: 'dog',
    featured: true,
    description: 'Food, toys, accessories and care for dogs of every size.',
  },
  {
    slug: 'dog-food',
    name: 'Dog Food',
    parent: 'dog',
    image: 'food',
    featured: true,
    attrs: [
      ['lifeStage', true, false],
      ['breedSize', true, false],
      ['flavor', true, false],
      ['weight', true, true],
    ],
  },
  { slug: 'dog-dry-food', name: 'Dry Dog Food', parent: 'dog-food', image: 'food' },
  { slug: 'dog-wet-food', name: 'Wet Dog Food', parent: 'dog-food', image: 'food' },
  { slug: 'dog-treats', name: 'Dog Treats', parent: 'dog-food', image: 'treat' },
  {
    slug: 'dog-toys',
    name: 'Dog Toys',
    parent: 'dog',
    featured: true,
    image: 'toy',
    attrs: [
      ['material', true, false],
      ['size', true, true],
    ],
  },
  {
    slug: 'dog-accessories',
    name: 'Dog Accessories',
    parent: 'dog',
    image: 'accessory',
    attrs: [
      ['size', true, true],
      ['color', true, true],
    ],
  },
  {
    slug: 'dog-collars-leashes',
    name: 'Collars & Leashes',
    parent: 'dog-accessories',
    featured: true,
    image: 'accessory',
  },
  { slug: 'dog-beds', name: 'Dog Beds', parent: 'dog-accessories', image: 'bed' },
  {
    slug: 'dog-grooming',
    name: 'Dog Grooming',
    parent: 'dog',
    image: 'grooming',
    attrs: [['volume', true, true]],
  },
  {
    slug: 'dog-health',
    name: 'Dog Health',
    parent: 'dog',
    image: 'health',
    attrs: [['packSize', true, true]],
  },

  {
    slug: 'cat',
    petType: true,
    name: 'Cat',
    image: 'cat',
    featured: true,
    description: 'Everything your cat needs, from kitten to senior.',
  },
  {
    slug: 'cat-food',
    name: 'Cat Food',
    parent: 'cat',
    image: 'food',
    featured: true,
    attrs: [
      ['lifeStage', true, false],
      ['flavor', true, false],
      ['weight', true, true],
    ],
  },
  { slug: 'cat-dry-food', name: 'Dry Cat Food', parent: 'cat-food', image: 'food' },
  { slug: 'cat-wet-food', name: 'Wet Cat Food', parent: 'cat-food', image: 'food' },
  { slug: 'cat-treats', name: 'Cat Treats', parent: 'cat-food', image: 'treat' },
  { slug: 'cat-accessories', name: 'Cat Accessories', parent: 'cat', image: 'litter' },
  {
    slug: 'cat-litter',
    name: 'Cat Litter',
    parent: 'cat-accessories',
    image: 'litter',
    featured: true,
    attrs: [
      ['litterType', true, false],
      ['weight', true, true],
    ],
  },
  {
    slug: 'cat-scratchers',
    name: 'Scratchers',
    parent: 'cat-accessories',
    image: 'bed',
    attrs: [['size', true, true]],
  },
  {
    slug: 'cat-toys',
    name: 'Cat Toys',
    parent: 'cat',
    image: 'toy',
    attrs: [
      ['material', true, false],
      ['color', true, true],
    ],
  },
  {
    slug: 'cat-grooming',
    name: 'Cat Grooming',
    parent: 'cat',
    image: 'grooming',
    attrs: [['volume', true, true]],
  },
  {
    slug: 'cat-health',
    name: 'Cat Health',
    parent: 'cat',
    image: 'health',
    attrs: [['volume', true, true]],
  },

  {
    slug: 'bird',
    petType: true,
    name: 'Bird',
    image: 'bird',
    featured: true,
    description: 'Seed mixes, cages and care for pet birds.',
  },
  {
    slug: 'bird-food',
    name: 'Bird Food',
    parent: 'bird',
    featured: true,
    image: 'food',
    attrs: [
      ['birdType', true, false],
      ['weight', true, true],
    ],
  },
  {
    slug: 'bird-accessories',
    name: 'Cages & Accessories',
    parent: 'bird',
    image: 'accessory',
    attrs: [['size', true, true]],
  },
  {
    slug: 'bird-health',
    name: 'Bird Health',
    parent: 'bird',
    image: 'health',
    attrs: [['volume', true, true]],
  },

  {
    slug: 'fish',
    petType: true,
    name: 'Fish',
    image: 'fish',
    featured: true,
    description: 'Fish food, water care and aquarium supplies.',
  },
  {
    slug: 'fish-food',
    name: 'Fish Food',
    parent: 'fish',
    featured: true,
    image: 'food',
    attrs: [
      ['fishType', true, false],
      ['weight', true, true],
    ],
  },
  {
    slug: 'fish-water-care',
    name: 'Water Care',
    parent: 'fish',
    image: 'health',
    attrs: [['volume', true, true]],
  },
  { slug: 'fish-aquarium', name: 'Aquarium Supplies', parent: 'fish', image: 'accessory' },

  // Non-pet category: proves the catalog is generic (no code changes needed).
  {
    slug: 'home-living',
    name: 'Home & Living',
    image: 'home',
    description: 'Kitchen, dining and decor essentials.',
  },
  {
    slug: 'home-kitchen',
    name: 'Kitchen & Dining',
    parent: 'home-living',
    featured: true,
    image: 'kitchen',
    attrs: [
      ['material', true, false],
      ['color', true, true],
    ],
  },
  {
    slug: 'home-decor',
    name: 'Home Decor',
    parent: 'home-living',
    image: 'decor',
    attrs: [
      ['material', true, false],
      ['color', true, true],
    ],
  },
];

const positions = new Map<string, number>();

export const categories: Category[] = defs.map((def) => {
  const siblingKey = def.parent ?? '';
  const position = positions.get(siblingKey) ?? 0;
  positions.set(siblingKey, position + 1);

  const attributes: CategoryAttribute[] = (def.attrs ?? []).map(
    ([code, isFilterable, isVariantAxis], i) => ({
      attributeId: attributeIdOf(code),
      isFilterable,
      isVariantAxis,
      position: i,
    }),
  );

  return {
    id: mockId(`category:${def.slug}`),
    parentId: def.parent ? mockId(`category:${def.parent}`) : null,
    slug: def.slug,
    name: def.name,
    ...(def.description ? { description: def.description } : {}),
    ...(def.image
      ? { image: mockImage('categories', `${def.image}.webp`, def.name, 400, 400) }
      : {}),
    attributes,
    position,
    isActive: true,
    isFeatured: def.featured ?? false,
    isPetType: def.petType ?? false,
  };
});

export function categoryIdOf(slug: string): string {
  const category = categories.find((c) => c.slug === slug);
  if (!category) throw new Error(`Unknown mock category "${slug}"`);
  return category.id;
}
