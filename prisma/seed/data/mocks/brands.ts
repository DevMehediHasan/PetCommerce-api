// Copied from the frontend repo (src/mocks/brands.ts) so the seed reproduces the mock shop exactly.
// Keep in sync by hand when the frontend mocks change. Seed data only — never imported by src/.

import type { Brand } from '../../../../src/contract/types/index.js';

import { mockId, mockImage } from './utils.js';

const defs: Array<[slug: string, name: string, featured: boolean, description: string]> = [
  ['royal-canin', 'Royal Canin', true, 'Breed- and size-specific nutrition developed with vets.'],
  ['pedigree', 'Pedigree', true, 'Complete, balanced everyday food for dogs.'],
  ['whiskas', 'Whiskas', true, 'Tasty, complete meals cats love.'],
  ['me-o', 'Me-O', true, 'Affordable, balanced nutrition for cats of every age.'],
  ['drools', 'Drools', false, 'Real-meat nutrition and supplements for dogs and cats.'],
  ['smartheart', 'SmartHeart', false, 'Quality pet food at an everyday price.'],
  ['purina-pro-plan', 'Purina Pro Plan', true, 'Advanced nutrition backed by science.'],
  ['kong', 'KONG', true, 'Durable toys for chewing, fetching and enrichment.'],
  ['tetra', 'Tetra', false, 'Fish food and water care for healthy aquariums.'],
  ['vitapol', 'Vitapol', false, 'Seed mixes and supplements for pet birds.'],
  ['pawco', 'PawCo', false, 'Everyday accessories, beds and grooming tools.'],
  ['homenest', 'HomeNest', false, 'Simple, well-made things for the home.'],
];

export const brands: Brand[] = defs.map(([slug, name, isFeatured, description], i) => ({
  id: mockId(`brand:${slug}`),
  slug,
  name,
  description,
  isFeatured,
  logo: mockImage('brands', `brand-${(i % 12) + 1}.png`, `${name} logo`, 240, 120),
}));

export function brandIdOf(slug: string): string {
  const brand = brands.find((b) => b.slug === slug);
  if (!brand) throw new Error(`Unknown mock brand "${slug}"`);
  return brand.id;
}
