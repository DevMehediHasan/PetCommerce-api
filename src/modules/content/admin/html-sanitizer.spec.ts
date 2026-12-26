import { describe, expect, it } from 'vitest';

import * as pages from '../../../../prisma/seed/data/content/pages/index.js';
import { blogPosts } from '../../../../prisma/seed/data/mocks/blog.js';
import { blocksToHtml } from '../../../../prisma/seed/lib/content-html.js';
import { MediaUrlRule, sanitizeContentHtml } from './html-sanitizer.js';

const BUCKET = 'https://media.petshop.test/petshop-media';
const rule = new MediaUrlRule(BUCKET);
const clean = (html: string) => sanitizeContentHtml(html, rule);

/** Nothing executable may survive in any of these. */
const DANGEROUS =
  /<script|<style|<iframe|<svg|<object|<embed|<math|\son\w+=|javascript:|data:|vbscript:/i;

const XSS: Array<[string, string]> = [
  ['script tag', '<p>a</p><script>alert(1)</script>'],
  ['img onerror', '<img src="/x.webp" onerror="alert(1)">'],
  ['javascript: link', '<a href="javascript:alert(1)">x</a>'],
  ['entity-obfuscated javascript:', '<a href="jav&#x09;ascript:alert(1)">x</a>'],
  [
    'decimal entities javascript:',
    '<a href="&#106;&#97;&#118;&#97;&#115;&#99;&#114;&#105;&#112;&#116;:alert(1)">x</a>',
  ],
  ['upper-case JAVASCRIPT:', '<a href="JaVaScRiPt:alert(1)">x</a>'],
  ['data: link', '<a href="data:text/html;base64,PHNjcmlwdD4=">x</a>'],
  ['data: image', '<img src="data:image/svg+xml;base64,PHN2Zz4=">'],
  ['svg with onload', '<svg onload="alert(1)"><circle r="1"/></svg><p>t</p>'],
  ['style tag and attribute', '<style>p{}</style><p style="color:red">t</p>'],
  ['iframe', '<iframe src="https://evil.example"></iframe><p>t</p>'],
  ['protocol-relative image', '<img src="//evil.example/x.png">'],
  ['backslash image', '<img src="/\\evil.example/x.png">'],
  ['form + input', '<form action="/x"><input name="a"><button>b</button></form>'],
  ['object/embed', '<object data="x.swf"></object><embed src="x.swf">'],
  ['nested a mess', '<a href="/ok"><a href="javascript:alert(1)">in</a></a>'],
  ['meta refresh', '<meta http-equiv="refresh" content="0;url=javascript:alert(1)">'],
  ['math/mglyph', '<math><mtext><mglyph><style><img src=x onerror=alert(1)>'],
  ['vbscript link', '<a href="vbscript:msgbox(1)">x</a>'],
  ['srcset/dataset', '<img src="/a.webp" srcset="javascript:alert(1)" data-x="1">'],
];

describe('sanitizeContentHtml', () => {
  it.each(XSS)('%s: nothing executable survives', (_name, input) => {
    const out = clean(input).html;
    expect(out).not.toMatch(DANGEROUS);
    // Sanitizing again changes nothing (stable output).
    expect(clean(out).html).toBe(out);
  });

  it('keeps allowed markup exactly', () => {
    const html =
      '<h2>Title</h2>\n<p>A <strong>b</strong> <em>c</em> <a href="/x">in</a> ' +
      '<a href="https://example.com" title="t">out</a> <a href="mailto:a@b.c">m</a></p>\n' +
      '<ul><li>1</li></ul>\n<table><thead><tr><th colspan="2">h</th></tr></thead>' +
      '<tbody><tr><td>a</td><td>b</td></tr></tbody></table>\n<blockquote>q</blockquote>\n' +
      `<figure><img src="${BUCKET}/catalog/a.webp" alt="a" width="800" height="600" />` +
      '<figcaption>c</figcaption></figure>';
    const out = clean(html);
    expect(out.html).toBe(html);
    expect(out.changed).toBe(false);
    expect(out.storageImages).toEqual([`${BUCKET}/catalog/a.webp`]);
  });

  it('h1 keeps its text, class only intro/note, ids and data-* dropped', () => {
    const out = clean(
      '<h1 id="x">Big</h1><p class="intro evil" data-x="1">i</p><aside class="note">n</aside>',
    ).html;
    expect(out).toBe('Big<p class="intro">i</p><aside class="note">n</aside>');
  });

  it('target=_blank always gets rel="noopener noreferrer"; other targets/rel dropped', () => {
    expect(clean('<a href="https://x.example" target="_blank" rel="opener">x</a>').html).toBe(
      '<a href="https://x.example" target="_blank" rel="noopener noreferrer">x</a>',
    );
    expect(clean('<a href="/x" target="_top" rel="opener">x</a>').html).toBe('<a href="/x">x</a>');
  });

  it('images: only site-relative paths or the media bucket; look-alike domains are rejected', () => {
    const rejected = [
      'https://petshop-media.evil.com/catalog/a.webp',
      'https://media.petshop.test.evil.com/petshop-media/a.webp',
      'https://media.petshop.test:8443/petshop-media/a.webp',
      'http://media.petshop.test/petshop-media/a.webp',
      'https://user@media.petshop.test/petshop-media/a.webp',
      'https://media.petshop.test/petshop-media-other/a.webp',
      'https://media.petshop.test/other/a.webp',
      'https://media.petshop.test/petshop-media/../other/a.webp',
      'https://evil.example/a.png',
      '//media.petshop.test/petshop-media/a.webp',
      'javascript:alert(1)',
    ];
    for (const src of rejected) {
      const out = clean(`<p>t</p><img src="${src}" alt="a">`);
      expect(out.rejectedImages, src).toHaveLength(1);
      expect(out.html, src).toBe('<p>t</p>');
      expect(out.storageImages, src).toEqual([]);
    }
    const ok = clean(`<img src="/images/a.webp" alt="a"><img src="${BUCKET}/blog/b.webp" alt="">`);
    expect(ok.rejectedImages).toEqual([]);
    expect(ok.storageImages).toEqual([`${BUCKET}/blog/b.webp`]);
  });

  it('empty after sanitizing: no text and no image', () => {
    expect(clean('<script>x</script><p>  </p><iframe></iframe>').empty).toBe(true);
    expect(clean('<p>&nbsp;</p>').empty).toBe(true);
    expect(clean('<img src="/a.webp" alt="">').empty).toBe(false);
    expect(clean('<p>hi</p>').empty).toBe(false);
  });

  it('seed pages are unchanged by the sanitizer (quotes in text are written as characters)', () => {
    for (const page of Object.values(pages)) {
      const html = blocksToHtml(page.blocks, page.intro);
      // Text "&#39;" / "&quot;" come out as ' and " (same text); nothing else may differ.
      const same = html.replace(/&#39;/g, "'").replace(/&quot;/g, '"');
      expect(clean(html).html, page.path).toBe(same);
    }
  });

  it('seed blog posts: unchanged except the sanitizer-test post, which loses only its hostile part', () => {
    const changed = blogPosts.filter((p) => clean(p.contentHtml).changed).map((p) => p.slug);
    const hostile = blogPosts.filter((p) => DANGEROUS.test(p.contentHtml)).map((p) => p.slug);
    expect(changed).toEqual(hostile);
    expect(hostile).toHaveLength(1);
    const post = blogPosts.find((p) => p.slug === hostile[0])!;
    const out = clean(post.contentHtml).html;
    expect(out).not.toMatch(DANGEROUS);
    // The text of the hostile paragraph survives; the comment and the handlers do not.
    expect(out).toContain('<p>Need help choosing equipment? <a>Ask us</a>.</p>');
    expect(out).not.toContain('<!--');
    const before = post.contentHtml.split('<!-- Sanitizer test')[0]!.trim();
    expect(out.startsWith(before)).toBe(true);
  });
});
