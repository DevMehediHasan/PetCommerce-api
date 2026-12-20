import { describe, expect, it } from 'vitest';

import { productQuerySchema } from './product-query.js';

const parse = (raw: Record<string, unknown>) => productQuerySchema.safeParse(raw);
const ok = (raw: Record<string, unknown>) => {
  const result = parse(raw);
  if (!result.success) throw new Error(result.error.message);
  return result.data;
};
const failedPaths = (raw: Record<string, unknown>) => {
  const result = parse(raw);
  return result.success ? [] : result.error.issues.map((i) => i.path.join('.'));
};

describe('productQuerySchema', () => {
  it('maps the frontend query string to ProductQuery', () => {
    expect(
      ok({
        page: '2',
        pageSize: '12',
        sort: 'price_asc',
        category: 'dog',
        q: '  royal canin ',
        brand: 'a, b,,c',
        minPrice: '100',
        maxPrice: '5000',
        minRating: '4',
        inStock: '1',
        featured: 'true',
        ids: '0199a000-0000-7000-8000-000000000001',
        tags: 'grain-free',
        exclude: '0199a000-0000-7000-8000-000000000002',
        'attr.lifeStage': 'adult,senior',
        'attr.breedSize': 'small',
        unrelated: 'ignored',
      }),
    ).toEqual({
      page: 2,
      pageSize: 12,
      sort: 'price_asc',
      category: 'dog',
      search: 'royal canin',
      brands: ['a', 'b', 'c'],
      minPrice: 100,
      maxPrice: 5000,
      minRating: 4,
      inStock: true,
      featured: true,
      ids: ['0199a000-0000-7000-8000-000000000001'],
      tags: ['grain-free'],
      exclude: ['0199a000-0000-7000-8000-000000000002'],
      attributes: { lifeStage: ['adult', 'senior'], breedSize: ['small'] },
    });
  });

  it('treats empty values and false flags as absent', () => {
    expect(ok({ q: '   ', brand: ',', inStock: '0', minRating: '0', 'attr.x': '' })).toEqual({});
  });

  it('uses the first value of a repeated key', () => {
    expect(ok({ page: ['3', '4'] })).toEqual({ page: 3 });
  });

  it('rejects malformed values', () => {
    expect(failedPaths({ page: 'abc' })).toEqual(['page']);
    expect(failedPaths({ page: '10001' })).toEqual(['page']);
    expect(failedPaths({ pageSize: '-5' })).toEqual(['pageSize']);
    expect(failedPaths({ minPrice: '1e3' })).toEqual(['minPrice']);
    expect(failedPaths({ sort: 'cheap' })).toEqual(['sort']);
    expect(failedPaths({ featured: 'yes' })).toEqual(['featured']);
    expect(failedPaths({ ids: 'x' })).toEqual(['ids.0']);
    expect(failedPaths({ q: 'x'.repeat(201) })).toEqual(['q']);
    expect(failedPaths({ brand: Array.from({ length: 101 }, (_, i) => i).join(',') })).toEqual([
      'brand',
    ]);
  });

  it('limits attribute filters', () => {
    const many = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`attr.a${i}`, 'x']));
    expect(failedPaths(many)).toEqual(['attr']);
    expect(failedPaths({ 'attr.9x': 'a' })).toEqual(['attr.9x']);
    expect(
      failedPaths({ 'attr.size': Array.from({ length: 101 }, (_, i) => i).join(',') }),
    ).toEqual(['attr.size']);
  });
});
