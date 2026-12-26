import sanitizeHtml from 'sanitize-html';

/**
 * Article HTML (blog posts, pages) is sanitized ON WRITE with the frontend's allow-list
 * (E:\PERSONAL\Ecom src/lib/content/sanitize.ts) plus `<aside>` and two classes the seeded pages
 * use (p.intro, aside.note). The frontend sanitizes again when it renders; the stored HTML is
 * already safe on its own.
 *
 * Removed: every other tag (script/style/iframe/svg/… with their content, the rest keep their
 * text — h1 included), every other attribute (on*, style, class, id, data-*), and URLs other
 * than https/http, mailto:, tel: and site-relative paths ("/x", never "//x" or "/\x").
 *
 * Images are stricter: `src` must be a site-relative path or a URL inside STORAGE_PUBLIC_URL
 * (same scheme, host and port, below its path). Any other image is REPORTED (the caller answers
 * 422) instead of silently dropped, so an editor never loses a picture without knowing.
 */

const ALLOWED_TAGS = [
  'p',
  'br',
  'hr',
  'h2',
  'h3',
  'h4',
  'strong',
  'b',
  'em',
  'i',
  'u',
  's',
  'small',
  'mark',
  'blockquote',
  'ul',
  'ol',
  'li',
  'a',
  'img',
  'figure',
  'figcaption',
  'code',
  'pre',
  'table',
  'thead',
  'tbody',
  'tr',
  'th',
  'td',
  'aside',
];

/** Dropped together with everything inside them (no text survives). */
const DROP_WITH_CONTENT = [
  'script',
  'style',
  'textarea',
  'option',
  'noscript',
  'iframe',
  'object',
  'embed',
  'svg',
  'math',
  'template',
  'title',
  'head',
];

/** Same link rule as the frontend, plus "/\": browsers read it as "//" (another host). */
const SAFE_HREF = /^(?:https?:|mailto:|tel:|\/(?![/\\]))/i;
const DIMENSION = /^\d{1,4}$/;

/** Content HTML input limit (characters, before sanitizing). The JSON body limit (100 KB, 413) applies first. */
export const CONTENT_HTML_MAX = 100_000;

export interface SanitizedHtml {
  html: string;
  /** Absolute image URLs inside the media bucket (to attach/detach their media rows). */
  storageImages: string[];
  /** Image src values that are not allowed (caller → 422). */
  rejectedImages: string[];
  /** No text and no image left. */
  empty: boolean;
  /** The output differs from the input (something was removed or normalized). */
  changed: boolean;
}

/**
 * Where uploaded images live: STORAGE_PUBLIC_URL's origin and path. A src counts only when its
 * parsed URL has the same origin and a path below that path — "petshop-media.evil.com", a
 * different port, user:pass@ tricks or "/petshop-media-other" never match.
 */
export class MediaUrlRule {
  private readonly origin: string;
  private readonly prefix: string;

  constructor(storagePublicUrl: string) {
    const base = new URL(storagePublicUrl);
    this.origin = base.origin;
    this.prefix = base.pathname.endsWith('/') ? base.pathname : `${base.pathname}/`;
  }

  /** The normalized URL when `src` is inside the media bucket, else null. */
  storageUrl(src: string): string | null {
    let url: URL;
    try {
      url = new URL(src);
    } catch {
      return null;
    }
    if (url.username || url.password || url.search || url.hash) return null;
    if (url.origin !== this.origin || !url.pathname.startsWith(this.prefix)) return null;
    return url.href;
  }
}

/** A site-relative path: "/images/x.webp", never "//host" or "/\host". */
function isSiteRelative(src: string): boolean {
  return /^\/(?![/\\])/.test(src) && !/[\s\\]/.test(src);
}

/** `media` null: no bucket images allowed (seed data has none). */
export function sanitizeContentHtml(input: string, media: MediaUrlRule | null): SanitizedHtml {
  const storageImages = new Set<string>();
  const rejectedImages: string[] = [];
  const html = sanitizeHtml(input, {
    allowedTags: ALLOWED_TAGS,
    allowedAttributes: {
      a: ['href', 'title', 'target', 'rel'],
      img: ['src', 'alt', 'title', 'width', 'height'],
      th: ['colspan', 'rowspan', 'title'],
      td: ['colspan', 'rowspan', 'title'],
      p: ['class', 'title'],
      aside: ['class', 'title'],
      '*': ['title'],
    },
    allowedClasses: { p: ['intro'], aside: ['note'] },
    allowedSchemes: ['http', 'https', 'mailto', 'tel'],
    allowedSchemesByTag: { img: ['http', 'https'] },
    allowProtocolRelative: false,
    nonTextTags: DROP_WITH_CONTENT,
    disallowedTagsMode: 'discard',
    transformTags: {
      a: (tagName, attribs) => {
        const out: Record<string, string> = {};
        const href = (attribs.href ?? '').trim();
        if (href && SAFE_HREF.test(href)) out.href = href;
        if (attribs.title) out.title = attribs.title;
        // A new tab never gets a handle on this page.
        if (out.href && attribs.target === '_blank') {
          out.target = '_blank';
          out.rel = 'noopener noreferrer';
        }
        return { tagName, attribs: out };
      },
      img: (tagName, attribs) => {
        const out: Record<string, string> = {};
        const src = (attribs.src ?? '').trim();
        const stored = media?.storageUrl(src) ?? null;
        if (stored) {
          out.src = stored;
          storageImages.add(stored);
        } else if (isSiteRelative(src)) {
          out.src = src;
        } else {
          rejectedImages.push(src.slice(0, 200));
          return { tagName, attribs: {} };
        }
        out.alt = attribs.alt ?? '';
        if (attribs.title) out.title = attribs.title;
        for (const key of ['width', 'height'] as const) {
          const value = attribs[key];
          if (value && DIMENSION.test(value)) out[key] = value;
        }
        return { tagName, attribs: out };
      },
    },
    // An image whose src was refused leaves nothing behind.
    exclusiveFilter: (frame) => frame.tag === 'img' && !frame.attribs.src,
  }).trim();

  const text = sanitizeHtml(html, { allowedTags: [], allowedAttributes: {} })
    .replace(/&nbsp;|\s/g, '')
    .trim();
  return {
    html,
    storageImages: [...storageImages],
    rejectedImages,
    empty: !text && !/<img\s/i.test(html),
    changed: html !== input.trim(),
  };
}
