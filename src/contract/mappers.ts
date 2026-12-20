import type { ImageAsset, SeoMeta } from './types/index.js';

/**
 * Small helpers shared by the response mappers. Mappers build every response object explicitly
 * (never spread a DB row): internal fields such as an image's mediaId never leak.
 */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** jsonb ImageAsset { url, alt, width, height, mediaId? } → ImageAsset (mediaId dropped). */
export function imageAsset(value: unknown): ImageAsset | null {
  if (!isRecord(value) || typeof value.url !== 'string') return null;
  return {
    url: value.url,
    alt: typeof value.alt === 'string' ? value.alt : '',
    width: typeof value.width === 'number' ? value.width : 0,
    height: typeof value.height === 'number' ? value.height : 0,
  };
}

export function imageAssets(value: unknown): ImageAsset[] {
  if (!Array.isArray(value)) return [];
  return value.map(imageAsset).filter((image): image is ImageAsset => image !== null);
}

/** SeoMeta from the seo_* columns; null when both are empty. */
export function seoMeta(title: string | null, description: string | null): SeoMeta | null {
  if (!title && !description) return null;
  return { ...(title ? { title } : {}), ...(description ? { description } : {}) };
}

/** Adds `key: value` only when value is not null/undefined (optional `key?:` contract fields). */
export function optional<K extends string, V>(
  key: K,
  value: V | null | undefined,
): { [P in K]?: V } {
  return (value === null || value === undefined ? {} : { [key]: value }) as { [P in K]?: V };
}

export const iso = (date: Date) => date.toISOString();
