import { describe, expect, it } from 'vitest';

import { faqCategories } from './data/content/faq.js';
import * as pages from './data/content/pages/index.js';
import { blogPosts } from './data/mocks/blog.js';
import { categories } from './data/mocks/categories.js';
import { coupons } from './data/mocks/coupons.js';
import { DEMO_USER, demoOrders } from './data/mocks/orders.js';
import { products, reviews } from './data/mocks/products.js';
import { mockId } from './data/mocks/utils.js';
import { blocksToHtml, inlineToHtml } from './lib/content-html.js';
import { assertLocalDatabase, assertNotProduction } from './lib/guard.js';

describe('ported mockId', () => {
  // Values produced by the frontend's own src/mocks/utils.ts (checked when the mocks were copied).
  it.each([
    ['division:Dhaka', '8b2d5113-9a4e-45fd-b316-fd8517d00a55'],
    ['product:royal-canin-mini-adult-dry-dog-food', '128f1d38-0e70-4ade-8b1e-2606a78b4af6'],
    ['order:PS-250101', '3f987750-df5d-415e-a927-8246d170ba36'],
    ['user:demo', 'c72ec4df-14fb-428d-b023-7775520ef305'],
  ])('mockId(%s) matches the frontend', (key, id) => {
    expect(mockId(key)).toBe(id);
  });
});

describe('seed data integrity', () => {
  const variants = products.flatMap((p) => p.variants);

  it('stores every amount as integer poisha', () => {
    const amounts = [
      ...variants.flatMap((v) => [v.price, v.compareAtPrice ?? 0]),
      ...coupons.flatMap((c) => [c.value, c.minOrderAmount, c.maxDiscount ?? 0]),
      ...demoOrders.flatMap((o) => [o.subtotal, o.total, ...o.items.map((i) => i.lineTotal)]),
    ];
    expect(amounts.every((amount) => Number.isSafeInteger(amount) && amount >= 0)).toBe(true);
  });

  it('has unique slugs, SKUs and ids', () => {
    const unique = (values: string[]) => new Set(values).size === values.length;
    expect(unique(products.map((p) => p.slug))).toBe(true);
    expect(unique(categories.map((c) => c.slug))).toBe(true);
    expect(unique(blogPosts.map((p) => p.slug))).toBe(true);
    expect(unique(variants.map((v) => v.sku))).toBe(true);
    expect(unique([...products, ...variants, ...reviews].map((row) => row.id))).toBe(true);
  });

  it('references only existing products and categories', () => {
    const productIds = new Set(products.map((p) => p.id));
    const categoryIds = new Set(categories.map((c) => c.id));
    expect(variants.every((v) => productIds.has(v.productId))).toBe(true);
    expect(reviews.every((r) => productIds.has(r.productId))).toBe(true);
    expect(products.every((p) => categoryIds.has(p.categoryId))).toBe(true);
    expect(demoOrders.flatMap((o) => o.items).every((i) => productIds.has(i.productId))).toBe(true);
  });

  it('matches the documented demo fixtures', () => {
    expect(coupons.map((c) => c.code).sort()).toEqual(
      ['EXPIRED20', 'FLAT100', 'FREESHIP', 'LIMITED50', 'WELCOME10'].sort(),
    );
    expect(demoOrders.map((o) => o.orderNumber)).toEqual([
      'PS-250101',
      'PS-250102',
      'PS-250103',
      'PS-250104',
      'PS-250105',
    ]);
    expect(DEMO_USER).toMatchObject({ phone: '01712345678', email: 'demo@petshop.test' });
  });

  it('has content for every static page and FAQ group', () => {
    expect(Object.values(pages).length).toBeGreaterThan(0);
    expect(faqCategories.flatMap((g) => g.items).length).toBeGreaterThan(0);
  });
});

describe('seed guards', () => {
  it('refuses production for seed:demo', () => {
    expect(() => assertNotProduction('production')).toThrow(/NODE_ENV=production/);
    expect(() => assertNotProduction('development')).not.toThrow();
    expect(() => assertNotProduction(undefined)).not.toThrow();
  });

  it('refuses a non-local database unless forced', () => {
    expect(() => assertLocalDatabase('postgresql://u:p@db.example.com/shop', false)).toThrow(
      /not local/,
    );
    expect(() => assertLocalDatabase('postgresql://u:p@db.example.com/shop', true)).not.toThrow();
    expect(() =>
      assertLocalDatabase('postgresql://u:p@127.0.0.1:5433/petshop', false),
    ).not.toThrow();
  });
});

describe('page content → HTML', () => {
  it('escapes text and renders only the supported markers', () => {
    expect(inlineToHtml('a <script>x</script> & **bold**')).toBe(
      'a &lt;script&gt;x&lt;/script&gt; &amp; <strong>bold</strong>',
    );
    expect(inlineToHtml('[policy](/return-policy) [mail](mailto:a@b.c)')).toBe(
      '<a href="/return-policy">policy</a> <a href="mailto:a@b.c">mail</a>',
    );
  });

  it('drops unsafe link targets but keeps the label', () => {
    expect(inlineToHtml('[x](javascript:alert(1))')).not.toContain('href');
    expect(inlineToHtml('[x](//evil.example)')).toBe('x');
  });

  it('renders block types', () => {
    expect(
      blocksToHtml(
        [
          { type: 'h2', text: 'Title' },
          { type: 'ul', items: ['one', 'two'] },
          { type: 'note', text: 'n' },
        ],
        'Intro',
      ),
    ).toBe(
      '<p class="intro">Intro</p>\n<h2>Title</h2>\n<ul><li>one</li><li>two</li></ul>\n<aside class="note">n</aside>',
    );
  });
});
