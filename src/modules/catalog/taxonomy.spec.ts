import { describe, expect, it } from 'vitest';

import type { Attribute } from '../../contract/types/index.js';
import { type CategoryRecord, Taxonomy } from './taxonomy.js';

const attr = (id: string): Attribute => ({ id, code: id, name: id, type: 'select', options: [] });

function category(
  id: string,
  parentId: string | null,
  position: number,
  extra: Partial<CategoryRecord> = {},
): CategoryRecord {
  const path = parentId ? `${parentId}/${id}` : id;
  return {
    id,
    parentId,
    slug: id,
    path,
    name: id.toUpperCase(),
    description: null,
    image: null,
    position,
    isActive: true,
    isFeatured: false,
    isPetType: false,
    seoTitle: null,
    seoDescription: null,
    attributes: [],
    ...extra,
  };
}

const ca = (attributeId: string, isFilterable: boolean, position: number) => ({
  attributeId,
  isFilterable,
  isVariantAxis: false,
  position,
});

const taxonomy = new Taxonomy(
  [
    category('cat', null, 1),
    category('dog', null, 0, { attributes: [ca('size', true, 0), ca('stage', true, 1)] }),
    category('food', 'dog', 0, {
      path: 'dog/food',
      attributes: [ca('size', false, 0), ca('flavor', true, 1)],
    }),
    category('hidden', 'dog', 1, { path: 'dog/hidden', isActive: false }),
    category('under-hidden', 'hidden', 0, { path: 'dog/hidden/under-hidden' }),
  ],
  [attr('size'), attr('stage'), attr('flavor')],
);

describe('Taxonomy', () => {
  it('hides inactive categories and everything below them', () => {
    expect(taxonomy.visible.map((c) => c.id)).toEqual(['dog', 'food', 'cat']);
    expect(taxonomy.categoryBySlug('under-hidden')).toBeUndefined();
  });

  it('effective attributes: ancestors first, a child overrides in place, positions renumbered', () => {
    const food = taxonomy.categoryBySlug('food')!;
    expect(
      taxonomy.effectiveAttributes(food).map((e) => [e.attributeId, e.isFilterable, e.position]),
    ).toEqual([
      ['size', false, 0],
      ['stage', true, 1],
      ['flavor', true, 2],
    ]);
  });

  it('breadcrumbs, descendants, list order', () => {
    const food = taxonomy.categoryByPath('dog/food')!;
    expect(taxonomy.breadcrumbs(food).map((b) => b.path)).toEqual(['dog', 'dog/food']);
    expect(taxonomy.descendantIds(taxonomy.categoryBySlug('dog')!)).toEqual(['dog', 'food']);
    // By position, ties in tree order.
    expect(taxonomy.list().map((c) => c.id)).toEqual(['dog', 'food', 'cat']);
    expect(taxonomy.tree().map((n) => [n.id, n.children.map((c) => c.id)])).toEqual([
      ['dog', ['food']],
      ['cat', []],
    ]);
  });

  it('omits optional fields that are empty', () => {
    const json = taxonomy.toCategory(taxonomy.categoryBySlug('cat')!);
    expect(Object.keys(json)).not.toContain('description');
    expect(Object.keys(json)).not.toContain('image');
    expect(Object.keys(json)).not.toContain('seo');
  });
});
