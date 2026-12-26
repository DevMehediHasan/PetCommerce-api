import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { referenced } from './media-sweep.service.js';

/**
 * Every column that can hold an image URL — a jsonb ImageAsset / ImageAsset[] (marked
 * `/// ImageAsset` in the schema) or article HTML (`*_html`) — must be in the sweep's
 * "still referenced" check, or the sweep could delete an image a page still shows.
 */
function imageColumns(): Array<{ table: string; column: string }> {
  const schema = readFileSync(new URL('../../../prisma/schema.prisma', import.meta.url), 'utf8');
  const found: Array<{ table: string; column: string }> = [];
  for (const model of schema.matchAll(/^model (\w+) \{([\s\S]*?)^\}/gm)) {
    const body = model[2]!;
    const table = /@@map\("([^"]+)"\)/.exec(body)?.[1];
    if (!table) continue;
    const lines = body.split('\n');
    lines.forEach((line, i) => {
      const doc = /^\s*\/\/\/ ImageAsset/.test(line);
      const field = (doc ? lines[i + 1] : line)?.trim() ?? '';
      const name = /^(\w+)\s/.exec(field)?.[1];
      if (!name) return;
      const column = /@map\("([^"]+)"\)/.exec(field)?.[1] ?? name;
      if (doc || /_html$/.test(column)) found.push({ table, column });
    });
  }
  return found;
}

describe('media sweep references', () => {
  const sql = referenced.sql.replace(/\s+/g, ' ');

  it('finds the image columns of the schema', () => {
    const columns = imageColumns().map((c) => `${c.table}.${c.column}`);
    expect(columns).toEqual(
      expect.arrayContaining([
        'banners.image',
        'banners.mobile_image',
        'blog_posts.cover',
        'blog_posts.author_avatar',
        'blog_posts.content_html',
        'pages.content_html',
        'brands.logo',
        'categories.image',
        'order_items.image',
        'reviews.images',
      ]),
    );
  });

  it.each(imageColumns())('$table.$column is checked before an image is deleted', (c) => {
    const pattern = new RegExp(`FROM ${c.table} x WHERE[^)]*x\\.${c.column}\\b`);
    expect(sql).toMatch(pattern);
  });
});
