// Copied from the frontend repo (src/mocks/content.ts) so the seed reproduces the mock shop exactly.
// Keep in sync by hand when the frontend mocks change. Seed data only — never imported by src/.

import type { Banner, FlashSale } from '../../../../src/contract/types/index.js';

import { mockId, mockImage } from './utils.js';
import { products } from './products.js';

export const banners: Banner[] = [
  {
    id: mockId('banner:hero-1'),
    title: 'Healthy food, happy pets',
    subtitle: 'Up to 15% off top dog and cat food brands',
    image: mockImage('banners', 'hero-1.webp', 'Pet food sale', 1600, 640),
    mobileImage: mockImage('banners', 'hero-1-mobile.webp', 'Pet food sale', 800, 800),
    href: '/c/dog/dog-food',
    ctaLabel: 'Shop food',
    placement: 'home_hero',
    position: 0,
    startsAt: null,
    endsAt: null,
    isActive: true,
  },
  {
    id: mockId('banner:hero-2'),
    title: 'Everything for your aquarium',
    subtitle: 'Fish food, water care and more',
    image: mockImage('banners', 'hero-2.webp', 'Aquarium supplies', 1600, 640),
    mobileImage: mockImage('banners', 'hero-2-mobile.webp', 'Aquarium supplies', 800, 800),
    href: '/c/fish',
    ctaLabel: 'Explore',
    placement: 'home_hero',
    position: 1,
    startsAt: null,
    endsAt: null,
    isActive: true,
  },
  {
    id: mockId('banner:hero-3'),
    title: 'Seed mixes for happy birds',
    subtitle: 'Budgie, cockatiel and lovebird food',
    image: mockImage('banners', 'hero-3.webp', 'Bird food', 1600, 640),
    mobileImage: mockImage('banners', 'hero-3-mobile.webp', 'Bird food', 800, 800),
    href: '/c/bird/bird-food',
    ctaLabel: 'Shop birds',
    placement: 'home_hero',
    position: 2,
    startsAt: null,
    endsAt: null,
    isActive: true,
  },
  {
    id: mockId('banner:promo-1'),
    title: 'Toys that last',
    subtitle: 'Durable chew and fetch toys',
    image: mockImage('banners', 'promo-1.webp', 'Dog toys', 1200, 400),
    href: '/c/dog/dog-toys',
    ctaLabel: 'Shop toys',
    placement: 'home_promo',
    position: 0,
    startsAt: null,
    endsAt: null,
    isActive: true,
  },
  {
    id: mockId('banner:promo-2'),
    title: 'New: Home & Living',
    subtitle: 'Mugs, bottles and decor',
    image: mockImage('banners', 'promo-2.webp', 'Home and living', 1200, 400),
    href: '/c/home-living',
    ctaLabel: 'Discover',
    placement: 'home_promo',
    position: 1,
    startsAt: null,
    endsAt: null,
    isActive: true,
  },
];

const FLASH_SALE_SLUGS = [
  'royal-canin-mini-adult-dry-dog-food',
  'whiskas-adult-ocean-fish-dry-cat-food',
  'kong-classic-dog-toy',
  'me-o-creamy-treats-salmon',
  'pedigree-dentastix-small-dogs',
  'tetra-aquasafe-water-conditioner',
];

export const flashSale: FlashSale = {
  id: mockId('flash-sale:winter'),
  title: 'Winter Flash Sale',
  // Fixed dates keep mock data deterministic (no Date.now() at module load).
  startsAt: '2026-12-01T00:00:00.000Z',
  endsAt: '2027-01-31T17:59:59.000Z',
  productIds: products.filter((p) => FLASH_SALE_SLUGS.includes(p.slug)).map((p) => p.id),
};
