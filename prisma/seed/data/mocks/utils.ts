// Copied from the frontend repo (src/mocks/utils.ts) so the seed reproduces the mock shop exactly.
// Keep in sync by hand when the frontend mocks change. Seed data only — never imported by src/.

/**
 * Helpers for building deterministic mock data. Everything here is pure: the same input
 * always produces the same output, so server and client renders agree.
 */
import type { ID, ImageAsset, ISODateString, Money } from '../../../../src/contract/types/index.js';

function fnv1a(input: string, seed: number): number {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** Deterministic RFC 4122-shaped (version 4, variant 10xx) UUID derived from a key. */
export function mockId(key: string): ID {
  const hex = [0x811c9dc5, 0x01234567, 0x89abcdef, 0x13579bdf]
    .map((seed) => fnv1a(key, seed).toString(16).padStart(8, '0'))
    .join('');
  const variant = ((parseInt(hex[16] ?? '0', 16) & 0x3) | 0x8).toString(16);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `${variant}${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-');
}

/** Taka → poisha. tk(1250.5) === 125050. */
export function tk(taka: number): Money {
  return Math.round(taka * 100);
}

/** Seeded PRNG (mulberry32) for repeatable "random" mock content. */
export function seededRandom(key: string): () => number {
  let state = fnv1a(key, 0x9e3779b9);
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Fixed reference "now" for mock timestamps (never Date.now(): keeps data deterministic). */
export const MOCK_ANCHOR = Date.parse('2026-12-01T06:00:00.000Z');

export function daysAgo(days: number, hours = 0): ISODateString {
  return new Date(MOCK_ANCHOR - (days * 24 + hours) * 3_600_000).toISOString();
}

export function mockImage(
  folder: 'products' | 'categories' | 'banners' | 'brands',
  file: string,
  alt: string,
  width = 800,
  height = 800,
): ImageAsset {
  return { url: `/mock/${folder}/${file}`, alt, width, height };
}
