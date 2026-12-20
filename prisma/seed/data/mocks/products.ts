// Copied from the frontend repo (src/mocks/products.ts) so the seed reproduces the mock shop exactly.
// Keep in sync by hand when the frontend mocks change. Seed data only — never imported by src/.

import type {
  AttributeValue,
  ImageAsset,
  Product,
  ProductVariant,
  Review,
} from '../../../../src/contract/types/index.js';

import { attributeByCode, attributeIdOf, optionIdOf } from './attributes.js';
import { brandIdOf } from './brands.js';
import { categoryIdOf } from './categories.js';
import { generateReviews } from './reviews.js';
import { daysAgo, mockId, mockImage, tk } from './utils.js';

/** Variant: axis option values, price (taka), compare-at price (taka), stock, image index. */
interface VariantDef {
  o: Record<string, string>;
  p: number;
  c?: number;
  s: number;
  /** Index into the product's images for a variant-specific image (e.g. a colour). */
  i?: number;
}

interface ProductDef {
  slug: string;
  name: string;
  brand: string | null;
  cat: string;
  /** "kind:indices" of placeholder images in public/mock/products, e.g. "food:1,2,3". */
  img: string;
  short: string;
  specs?: Record<string, string[]>;
  variants: VariantDef[];
  sold: number;
  /** Days before the mock anchor date the product was created. */
  age: number;
  reviews: number;
  rating?: number;
  featured?: boolean;
  tags?: string[];
  status?: Product['status'];
}

const KIND_COPY: Record<string, string> = {
  food: 'Made with quality protein and balanced vitamins and minerals to support digestion, a healthy coat and everyday energy. Store in a cool, dry place and reseal after opening. Introduce gradually over 7 days when switching food.',
  treat:
    'A tasty reward for training and everyday bonding. Feed as a treat alongside a complete, balanced diet and always keep fresh water available.',
  toy: 'Built for safe, supervised play. Check the toy regularly and replace it if it becomes damaged.',
  accessory:
    'Comfortable everyday design with sturdy stitching and hardware. Measure before ordering to pick the right size.',
  bed: 'Soft, supportive and easy to keep clean. Machine-washable cover; air dry for best results.',
  grooming: 'Gentle formula for regular grooming. For external use only. Avoid contact with eyes.',
  health:
    'Supports everyday health as part of a balanced routine. Consult your vet before use if your pet is on medication.',
  litter: 'Low-dust formula that locks in odour. Scoop daily and top up as needed.',
  fish: 'Supports healthy aquariums and vibrant fish. Follow the dosing instructions on the pack.',
  bird: 'Supports healthy, active birds. Provide fresh water and clean the cage regularly.',
  kitchen: 'Durable everyday design that is easy to clean.',
  decor: 'A simple, well-made piece that fits any room.',
};

const defs: ProductDef[] = [
  /* ── Dog food ─────────────────────────────────────────────── */
  {
    slug: 'royal-canin-mini-adult-dry-dog-food',
    name: 'Royal Canin Mini Adult Dry Dog Food',
    brand: 'royal-canin',
    cat: 'dog-dry-food',
    img: 'food:1,2,3',
    short: 'Complete nutrition for small adult dogs (1–10 kg) from 10 months to 8 years.',
    specs: { lifeStage: ['adult'], breedSize: ['small'], flavor: ['chicken'] },
    // Edge case: per-variant stock — one variant sold out, one low stock.
    variants: [
      { o: { weight: '1kg' }, p: 1650, c: 1800, s: 25 },
      { o: { weight: '2kg' }, p: 3150, s: 0 },
      { o: { weight: '4kg' }, p: 6000, c: 6400, s: 3 },
    ],
    sold: 540,
    age: 300,
    reviews: 14,
    rating: 4.7,
    featured: true,
    tags: ['best-seller'],
  },
  {
    slug: 'royal-canin-maxi-puppy-dry-dog-food',
    name: 'Royal Canin Maxi Puppy Dry Dog Food',
    brand: 'royal-canin',
    cat: 'dog-dry-food',
    img: 'food:2,3',
    short: 'Growth formula for large-breed puppies (26–44 kg adult weight) up to 15 months.',
    specs: { lifeStage: ['baby'], breedSize: ['large'], flavor: ['chicken'] },
    variants: [
      { o: { weight: '4kg' }, p: 6900, s: 10 },
      { o: { weight: '10kg' }, p: 15500, c: 16200, s: 4 },
    ],
    sold: 120,
    age: 200,
    reviews: 6,
    rating: 4.5,
  },
  {
    slug: 'pedigree-adult-chicken-vegetables-dry-dog-food',
    name: 'Pedigree Adult Chicken & Vegetables Dry Dog Food',
    brand: 'pedigree',
    cat: 'dog-dry-food',
    img: 'food:3,4',
    short: 'Everyday complete food for adult dogs with real chicken and vegetables.',
    specs: { lifeStage: ['adult'], breedSize: ['all-sizes'], flavor: ['chicken'] },
    variants: [
      { o: { weight: '1-2kg' }, p: 690, c: 750, s: 40 },
      { o: { weight: '3kg' }, p: 1590, s: 30 },
      { o: { weight: '10kg' }, p: 4950, c: 5300, s: 8 },
    ],
    sold: 910,
    age: 400,
    reviews: 20,
    rating: 4.4,
    featured: true,
    tags: ['best-seller'],
  },
  {
    slug: 'pedigree-puppy-milk-chicken-dry-dog-food',
    name: 'Pedigree Puppy Milk & Chicken Dry Dog Food',
    brand: 'pedigree',
    cat: 'dog-dry-food',
    img: 'food:4,1',
    short: 'Supports healthy growth in puppies with calcium and DHA.',
    specs: { lifeStage: ['baby'], breedSize: ['all-sizes'], flavor: ['chicken'] },
    variants: [
      { o: { weight: '1-2kg' }, p: 720, s: 22 },
      { o: { weight: '3kg' }, p: 1690, c: 1790, s: 15 },
    ],
    sold: 260,
    age: 150,
    reviews: 9,
    rating: 4.3,
  },
  {
    slug: 'drools-puppy-starter-chicken-egg-dry-dog-food',
    name: 'Drools Puppy Starter Chicken & Egg Dry Dog Food',
    brand: 'drools',
    cat: 'dog-dry-food',
    img: 'food:1',
    short: 'Starter food for weaning puppies with real chicken and egg.',
    specs: { lifeStage: ['baby'], breedSize: ['all-sizes'], flavor: ['chicken'] },
    // Edge case: completely out of stock.
    variants: [
      { o: { weight: '1-2kg' }, p: 650, c: 700, s: 0 },
      { o: { weight: '3kg' }, p: 1500, s: 0 },
    ],
    sold: 180,
    age: 220,
    reviews: 4,
    rating: 4.0,
  },
  {
    slug: 'smartheart-adult-beef-milk-dry-dog-food',
    name: 'SmartHeart Adult Beef & Milk Dry Dog Food',
    brand: 'smartheart',
    cat: 'dog-dry-food',
    img: 'food:2',
    short: 'Balanced everyday nutrition for medium-breed adult dogs.',
    specs: { lifeStage: ['adult'], breedSize: ['medium'], flavor: ['beef'] },
    variants: [
      { o: { weight: '1-5kg' }, p: 780, c: 850, s: 18 },
      { o: { weight: '3kg' }, p: 1480, s: 12 },
    ],
    // Edge case: no reviews.
    sold: 35,
    age: 20,
    reviews: 0,
    tags: ['new'],
  },
  {
    slug: 'purina-pro-plan-small-mini-adult-lamb',
    name: 'Purina Pro Plan Small & Mini Adult Lamb Dry Dog Food',
    brand: 'purina-pro-plan',
    cat: 'dog-dry-food',
    img: 'food:3',
    short: 'Lamb and rice formula for small adult dogs with sensitive skin.',
    specs: { lifeStage: ['adult'], breedSize: ['small'], flavor: ['lamb'] },
    variants: [{ o: { weight: '3kg' }, p: 4200, c: 4500, s: 6 }],
    sold: 48,
    age: 60,
    reviews: 3,
    rating: 4.6,
  },
  {
    slug: 'pedigree-adult-chicken-chunks-gravy-pouch',
    name: 'Pedigree Adult Chicken Chunks in Gravy Wet Dog Food Pouch',
    brand: 'pedigree',
    cat: 'dog-wet-food',
    img: 'food:4',
    short: 'Juicy chicken chunks in gravy — a complete meal or a tasty topper.',
    specs: { lifeStage: ['adult'], breedSize: ['all-sizes'], flavor: ['chicken'] },
    // Edge case: no discount.
    variants: [{ o: { weight: '80g' }, p: 75, s: 120 }],
    sold: 1200,
    age: 330,
    reviews: 11,
    rating: 4.5,
    tags: ['best-seller'],
  },
  {
    slug: 'royal-canin-mini-adult-wet-dog-food-loaf',
    name: 'Royal Canin Mini Adult Wet Dog Food in Loaf',
    brand: 'royal-canin',
    cat: 'dog-wet-food',
    img: 'food:1',
    short: 'Fine loaf texture for small adult dogs.',
    specs: { lifeStage: ['adult'], breedSize: ['small'], flavor: ['chicken'] },
    variants: [{ o: { weight: '85g' }, p: 195, s: 50 }],
    sold: 140,
    age: 90,
    reviews: 2,
    rating: 5,
  },
  {
    slug: 'pedigree-dentastix-small-dogs',
    name: 'Pedigree Dentastix Daily Oral Care Treats for Small Dogs',
    brand: 'pedigree',
    cat: 'dog-treats',
    img: 'treat:1,2',
    short: 'Clinically proven to reduce tartar build-up by up to 80%.',
    specs: { lifeStage: ['adult'], breedSize: ['small'], flavor: ['chicken'] },
    variants: [{ o: { weight: '110g' }, p: 399, c: 450, s: 60 }],
    sold: 700,
    age: 250,
    reviews: 16,
    rating: 4.6,
    featured: true,
  },
  {
    slug: 'drools-chicken-jerky-strips-dog-treats',
    name: 'Drools Chicken Jerky Strips Dog Treats',
    brand: 'drools',
    cat: 'dog-treats',
    img: 'treat:3',
    short: 'Real chicken jerky strips for training and rewards.',
    specs: { lifeStage: ['all-life-stages'], breedSize: ['all-sizes'], flavor: ['chicken'] },
    // Edge case: price with poisha (৳349.50).
    variants: [{ o: { weight: '100g' }, p: 349.5, s: 25 }],
    sold: 95,
    age: 45,
    reviews: 5,
    rating: 4.2,
  },

  /* ── Dog toys & accessories ───────────────────────────────── */
  {
    slug: 'kong-classic-dog-toy',
    name: 'KONG Classic Durable Rubber Dog Toy',
    brand: 'kong',
    cat: 'dog-toys',
    img: 'toy:1,2',
    short: 'The iconic stuffable rubber toy for chewing, fetching and enrichment.',
    specs: { material: ['rubber'] },
    variants: [
      { o: { size: 's' }, p: 850, c: 950, s: 15 },
      { o: { size: 'm' }, p: 1150, s: 0 },
      { o: { size: 'l' }, p: 1450, c: 1600, s: 7 },
    ],
    sold: 380,
    age: 365,
    reviews: 18,
    rating: 4.8,
    featured: true,
    tags: ['best-seller'],
  },
  {
    slug: 'pawco-rope-tug-toy-3-knot',
    name: 'PawCo Rope Tug Toy with 3 Knots',
    brand: 'pawco',
    cat: 'dog-toys',
    img: 'toy:3',
    short: 'Braided cotton rope for tug-of-war and gentle dental cleaning.',
    specs: { material: ['rope'] },
    variants: [
      { o: { size: 'm' }, p: 290, s: 40 },
      { o: { size: 'l' }, p: 390, s: 25 },
    ],
    sold: 150,
    age: 30,
    reviews: 0,
    tags: ['new'],
  },
  {
    slug: 'kong-squeezz-ball-dog-toy',
    name: 'KONG Squeezz Ball Squeaky Dog Toy',
    brand: 'kong',
    cat: 'dog-toys',
    img: 'toy:4',
    short: 'Bouncy squeaky ball for fetch.',
    specs: { material: ['rubber'] },
    variants: [
      { o: { size: 'm' }, p: 690, c: 790, s: 20 },
      { o: { size: 'l' }, p: 890, c: 990, s: 9 },
    ],
    sold: 88,
    age: 75,
    reviews: 7,
    rating: 4.3,
  },
  {
    slug: 'pawco-adjustable-nylon-dog-collar',
    name: 'PawCo Adjustable Nylon Dog Collar',
    brand: 'pawco',
    cat: 'dog-collars-leashes',
    img: 'accessory:1,2,3',
    short: 'Soft, adjustable nylon collar with a quick-release buckle and D-ring.',
    specs: { material: ['nylon'] },
    // Two variant axes: size × color.
    variants: [
      { o: { size: 's', color: 'red' }, p: 350, s: 12, i: 0 },
      { o: { size: 's', color: 'blue' }, p: 350, s: 0, i: 1 },
      { o: { size: 'm', color: 'red' }, p: 400, s: 8, i: 0 },
      { o: { size: 'm', color: 'black' }, p: 400, s: 14, i: 2 },
      { o: { size: 'l', color: 'blue' }, p: 450, s: 5, i: 1 },
      { o: { size: 'l', color: 'black' }, p: 450, s: 2, i: 2 },
    ],
    sold: 210,
    age: 180,
    reviews: 7,
    rating: 4.1,
  },
  {
    slug: 'pawco-reflective-nylon-dog-leash',
    name: 'PawCo Reflective Nylon Dog Leash 1.5 m',
    brand: 'pawco',
    cat: 'dog-collars-leashes',
    img: 'accessory:3',
    short: 'Reflective stitching for safer evening walks.',
    specs: { material: ['nylon'] },
    variants: [
      { o: { size: 'm', color: 'red' }, p: 550, c: 650, s: 10 },
      { o: { size: 'm', color: 'black' }, p: 550, c: 650, s: 16 },
    ],
    sold: 77,
    age: 110,
    reviews: 3,
    rating: 4.0,
  },
  {
    slug: 'pawco-orthopedic-memory-foam-calming-donut-dog-bed',
    // Edge case: very long product name.
    name: 'PawCo Premium Ultra-Soft Orthopedic Memory Foam Calming Donut Dog Bed with Removable Washable Cover and Anti-Slip Bottom for Small, Medium and Large Breeds',
    brand: 'pawco',
    cat: 'dog-beds',
    img: 'bed:1,2,3',
    short: 'Raised rim for head support and memory foam base for joints.',
    variants: [
      { o: { size: 's', color: 'beige' }, p: 1850, c: 2200, s: 6 },
      { o: { size: 'm', color: 'beige' }, p: 2450, c: 2900, s: 4 },
      { o: { size: 'l', color: 'grey' }, p: 3200, c: 3800, s: 1 },
    ],
    sold: 40,
    age: 70,
    reviews: 4,
    rating: 4.5,
  },
  {
    slug: 'natural-neem-dog-shampoo',
    name: 'Natural Neem Anti-Tick & Flea Dog Shampoo',
    // Edge case: unbranded product.
    brand: null,
    cat: 'dog-grooming',
    img: 'grooming:1',
    short: 'Herbal neem formula that helps keep ticks and fleas away.',
    variants: [
      { o: { volume: '200ml' }, p: 380, s: 30 },
      { o: { volume: '500ml' }, p: 790, c: 850, s: 11 },
    ],
    sold: 160,
    age: 140,
    reviews: 6,
    rating: 4.2,
  },
  {
    slug: 'pawco-double-sided-grooming-brush',
    name: 'PawCo Double-Sided Grooming Brush',
    brand: 'pawco',
    cat: 'dog-grooming',
    img: 'grooming:2',
    short: 'Pin side detangles, bristle side smooths and adds shine.',
    // Edge case: single variant with no axis values.
    variants: [{ o: {}, p: 450, s: 22 }],
    sold: 64,
    age: 95,
    reviews: 0,
  },
  {
    slug: 'drools-absolute-calcium-bone-tablets',
    name: 'Drools Absolute Calcium Bone Tablets for Dogs',
    brand: 'drools',
    cat: 'dog-health',
    img: 'health:1',
    short: 'Calcium and phosphorus supplement for strong bones and teeth.',
    variants: [
      { o: { packSize: '30-tablets' }, p: 450, s: 35 },
      { o: { packSize: '60-tablets' }, p: 820, c: 900, s: 18 },
    ],
    sold: 230,
    age: 260,
    reviews: 5,
    rating: 4.4,
  },

  /* ── Cat ──────────────────────────────────────────────────── */
  {
    slug: 'whiskas-adult-ocean-fish-dry-cat-food',
    name: 'Whiskas Adult Ocean Fish Dry Cat Food',
    brand: 'whiskas',
    cat: 'cat-dry-food',
    img: 'food:2,3,4',
    short: 'Complete and balanced food for adult cats with real ocean fish.',
    specs: { lifeStage: ['adult'], flavor: ['fish'] },
    variants: [
      { o: { weight: '480g' }, p: 520, c: 560, s: 40 },
      { o: { weight: '1-2kg' }, p: 1150, s: 25 },
      { o: { weight: '7kg' }, p: 5900, c: 6500, s: 4 },
    ],
    sold: 1350,
    age: 420,
    reviews: 22,
    rating: 4.6,
    featured: true,
    tags: ['best-seller'],
  },
  {
    slug: 'me-o-kitten-ocean-fish-dry-cat-food',
    name: 'Me-O Kitten Ocean Fish Dry Cat Food',
    brand: 'me-o',
    cat: 'cat-dry-food',
    img: 'food:1,2',
    short: 'Small kibble for kittens from 1 to 12 months.',
    specs: { lifeStage: ['baby'], flavor: ['fish'] },
    variants: [
      { o: { weight: '400g' }, p: 380, s: 50 },
      { o: { weight: '1-1kg' }, p: 920, c: 990, s: 20 },
    ],
    sold: 640,
    age: 280,
    reviews: 10,
    rating: 4.5,
  },
  {
    slug: 'royal-canin-indoor-27-adult-dry-cat-food',
    name: 'Royal Canin Indoor 27 Adult Dry Cat Food',
    brand: 'royal-canin',
    cat: 'cat-dry-food',
    img: 'food:3',
    short: 'For indoor cats aged 1–7 years; helps reduce stool odour and hairballs.',
    specs: { lifeStage: ['adult'], flavor: ['chicken'] },
    variants: [
      { o: { weight: '400g' }, p: 990, s: 14 },
      { o: { weight: '2kg' }, p: 4300, c: 4600, s: 6 },
    ],
    sold: 210,
    age: 190,
    reviews: 8,
    rating: 4.7,
    featured: true,
  },
  {
    slug: 'purina-pro-plan-sterilised-adult-salmon-tuna',
    name: 'Purina Pro Plan Sterilised Adult Salmon & Tuna Dry Cat Food',
    brand: 'purina-pro-plan',
    cat: 'cat-dry-food',
    img: 'food:4',
    short: 'Helps maintain ideal weight in neutered cats.',
    specs: { lifeStage: ['adult'], flavor: ['salmon', 'tuna'] },
    // Edge case: no discount AND no reviews.
    variants: [{ o: { weight: '1-5kg' }, p: 3450, s: 9 }],
    sold: 12,
    age: 10,
    reviews: 0,
    tags: ['new'],
  },
  {
    slug: 'whiskas-tuna-in-jelly-wet-cat-food-pouch',
    name: 'Whiskas Tuna in Jelly Wet Cat Food Pouch',
    brand: 'whiskas',
    cat: 'cat-wet-food',
    img: 'food:1',
    short: 'Tender tuna pieces in jelly — complete wet food for adult cats.',
    specs: { lifeStage: ['adult'], flavor: ['tuna'] },
    variants: [{ o: { weight: '85g' }, p: 70, s: 200 }],
    sold: 2100,
    age: 380,
    reviews: 13,
    rating: 4.6,
    tags: ['best-seller'],
  },
  {
    slug: 'me-o-creamy-treats-salmon',
    name: 'Me-O Creamy Treats Salmon Flavour',
    brand: 'me-o',
    cat: 'cat-treats',
    img: 'treat:2,4',
    short: 'Lickable creamy treat — 4 sachets × 15 g.',
    specs: { lifeStage: ['all-life-stages'], flavor: ['salmon'] },
    variants: [{ o: { weight: '60g' }, p: 250, c: 280, s: 70 }],
    sold: 820,
    age: 160,
    reviews: 9,
    rating: 4.8,
    featured: true,
  },
  {
    slug: 'me-o-clumping-cat-litter-lavender',
    name: 'Me-O Clumping Cat Litter Lavender',
    brand: 'me-o',
    cat: 'cat-litter',
    img: 'litter:1,2',
    short: 'Fast-clumping bentonite litter with a fresh lavender scent.',
    specs: { litterType: ['clumping'] },
    variants: [
      { o: { weight: '5kg' }, p: 690, s: 30 },
      { o: { weight: '10kg' }, p: 1290, c: 1390, s: 12 },
    ],
    sold: 450,
    age: 300,
    reviews: 7,
    rating: 4.3,
  },
  {
    slug: 'pawco-silica-crystal-cat-litter',
    name: 'PawCo Silica Crystal Cat Litter',
    brand: 'pawco',
    cat: 'cat-litter',
    img: 'litter:3',
    short: 'Lightweight crystals that absorb moisture and lock in odour.',
    specs: { litterType: ['silica'] },
    // Edge case: low stock (2 left).
    variants: [{ o: { weight: '2kg' }, p: 850, s: 2 }],
    sold: 60,
    age: 50,
    reviews: 1,
    rating: 4,
  },
  {
    slug: 'pawco-cardboard-cat-scratcher-lounge',
    name: 'PawCo Cardboard Cat Scratcher Lounge',
    brand: 'pawco',
    cat: 'cat-scratchers',
    img: 'bed:4',
    short: 'Curved corrugated lounge to scratch, stretch and nap.',
    variants: [
      { o: { size: 'm' }, p: 990, s: 8 },
      { o: { size: 'l' }, p: 1390, c: 1550, s: 3 },
    ],
    sold: 55,
    age: 85,
    reviews: 4,
    rating: 4.4,
  },
  {
    slug: 'pawco-feather-teaser-wand-cat-toy',
    name: 'PawCo Feather Teaser Wand Cat Toy',
    brand: 'pawco',
    cat: 'cat-toys',
    img: 'toy:2,3',
    short: 'Interactive wand with a bell and natural feathers.',
    specs: { material: ['plush'] },
    variants: [
      { o: { color: 'pink' }, p: 250, c: 300, s: 25 },
      { o: { color: 'blue' }, p: 250, c: 300, s: 0 },
    ],
    sold: 300,
    age: 120,
    reviews: 6,
    rating: 4.2,
  },
  {
    slug: 'catnip-plush-mouse-toy-3-pack',
    name: 'Catnip Plush Mouse Toy (Pack of 3)',
    brand: null,
    cat: 'cat-toys',
    img: 'toy:1',
    short: 'Soft plush mice filled with dried catnip.',
    specs: { material: ['plush'] },
    variants: [{ o: { color: 'grey' }, p: 199, s: 45 }],
    sold: 140,
    age: 25,
    reviews: 0,
    tags: ['new'],
  },
  {
    slug: 'pawco-cat-dry-shampoo-foam',
    name: 'PawCo Waterless Cat Dry Shampoo Foam',
    brand: 'pawco',
    cat: 'cat-grooming',
    img: 'grooming:3',
    short: 'No-rinse foam for cats who hate baths.',
    variants: [{ o: { volume: '200ml' }, p: 450, s: 15 }],
    sold: 42,
    age: 65,
    reviews: 2,
    rating: 3.5,
  },
  {
    slug: 'drools-cat-multivitamin-syrup',
    name: 'Drools Cat Multivitamin Syrup',
    brand: 'drools',
    cat: 'cat-health',
    img: 'health:2',
    short: 'Daily multivitamin for coat, immunity and appetite.',
    variants: [
      { o: { volume: '100ml' }, p: 350, s: 20 },
      { o: { volume: '200ml' }, p: 620, c: 680, s: 10 },
    ],
    sold: 90,
    age: 100,
    reviews: 3,
    rating: 4.0,
  },

  /* ── Bird ─────────────────────────────────────────────────── */
  {
    slug: 'vitapol-economic-food-for-budgies',
    name: 'Vitapol Economic Food for Budgies',
    brand: 'vitapol',
    cat: 'bird-food',
    img: 'bird:1,2',
    short: 'Seed mix with millet and canary seed for budgerigars.',
    specs: { birdType: ['budgie'] },
    variants: [
      { o: { weight: '500g' }, p: 390, c: 420, s: 30 },
      { o: { weight: '1kg' }, p: 720, s: 18 },
    ],
    sold: 310,
    age: 210,
    reviews: 5,
    rating: 4.4,
  },
  {
    slug: 'vitapol-premium-food-cockatiels-lovebirds',
    name: 'Vitapol Premium Food for Cockatiels & Lovebirds',
    brand: 'vitapol',
    cat: 'bird-food',
    img: 'bird:3',
    short: 'Premium seed and fruit mix for medium parakeets.',
    specs: { birdType: ['cockatiel', 'lovebird'] },
    variants: [{ o: { weight: '500g' }, p: 480, s: 14 }],
    sold: 70,
    age: 130,
    reviews: 2,
    rating: 5,
  },
  {
    slug: 'pawco-bird-cage-medium-perches-feeders',
    name: 'PawCo Bird Cage with Perches & Feeders',
    brand: 'pawco',
    cat: 'bird-accessories',
    img: 'bird:4',
    short: 'Powder-coated cage with two perches, two feeders and a pull-out tray.',
    variants: [
      { o: { size: 'm' }, p: 2900, s: 5 },
      { o: { size: 'l' }, p: 4200, c: 4600, s: 2 },
    ],
    sold: 33,
    age: 160,
    reviews: 3,
    rating: 4.0,
  },
  {
    slug: 'vitapol-vitamin-drops-for-birds',
    name: 'Vitapol Vitamin Drops for Birds',
    brand: 'vitapol',
    cat: 'bird-health',
    img: 'health:3',
    short: 'Add to drinking water to support immunity and moulting.',
    variants: [{ o: { volume: '30ml' }, p: 320, s: 25 }],
    sold: 58,
    age: 40,
    reviews: 0,
  },

  /* ── Fish ─────────────────────────────────────────────────── */
  {
    slug: 'tetramin-tropical-flakes',
    name: 'Tetra TetraMin Tropical Flakes Fish Food',
    brand: 'tetra',
    cat: 'fish-food',
    img: 'fish:1,2',
    short: 'Complete flake food for all tropical fish.',
    specs: { fishType: ['tropical', 'betta'] },
    variants: [
      { o: { weight: '20g' }, p: 320, s: 40 },
      { o: { weight: '50g' }, p: 690, c: 750, s: 22 },
    ],
    sold: 400,
    age: 350,
    reviews: 12,
    rating: 4.6,
    featured: true,
  },
  {
    slug: 'tetra-goldfish-colour-pellets',
    name: 'Tetra Goldfish Colour Pellets',
    brand: 'tetra',
    cat: 'fish-food',
    img: 'fish:3',
    short: 'Floating pellets that enhance natural goldfish colours.',
    specs: { fishType: ['goldfish'] },
    variants: [{ o: { weight: '100g' }, p: 450, s: 16 }],
    sold: 95,
    age: 230,
    reviews: 4,
    rating: 4.3,
  },
  {
    slug: 'tetra-aquasafe-water-conditioner',
    name: 'Tetra AquaSafe Water Conditioner',
    brand: 'tetra',
    cat: 'fish-water-care',
    img: 'health:4',
    short: 'Makes tap water safe for fish instantly.',
    variants: [
      { o: { volume: '100ml' }, p: 520, s: 20 },
      { o: { volume: '250ml' }, p: 1050, c: 1150, s: 7 },
    ],
    sold: 130,
    age: 240,
    reviews: 6,
    rating: 4.5,
  },
  {
    slug: 'pawco-silent-aquarium-air-pump',
    name: 'PawCo Silent Aquarium Air Pump (Single Outlet)',
    brand: 'pawco',
    cat: 'fish-aquarium',
    img: 'fish:4',
    short: 'Quiet air pump for tanks up to 60 litres.',
    variants: [{ o: {}, p: 890, s: 10 }],
    sold: 47,
    age: 55,
    reviews: 0,
  },

  /* ── Draft (must never appear in the shop) ────────────────── */
  {
    slug: 'royal-canin-persian-adult-coming-soon',
    name: 'Royal Canin Persian Adult Dry Cat Food',
    brand: 'royal-canin',
    cat: 'cat-dry-food',
    img: 'food:2',
    short: 'Coming soon.',
    specs: { lifeStage: ['adult'], flavor: ['chicken'] },
    variants: [{ o: { weight: '2kg' }, p: 4500, s: 0 }],
    sold: 0,
    age: 2,
    reviews: 0,
    status: 'draft',
  },

  /* ── Home & Living (non-pet category) ─────────────────────── */
  {
    slug: 'homenest-ceramic-coffee-mug-350ml',
    name: 'HomeNest Ceramic Coffee Mug 350 ml',
    brand: 'homenest',
    cat: 'home-kitchen',
    img: 'kitchen:1,2',
    short: 'Stoneware mug with a comfortable handle. Microwave and dishwasher safe.',
    specs: { material: ['ceramic'] },
    variants: [
      { o: { color: 'white' }, p: 450, c: 520, s: 30 },
      { o: { color: 'blue' }, p: 450, c: 520, s: 12 },
      { o: { color: 'grey' }, p: 450, c: 520, s: 0 },
    ],
    sold: 85,
    age: 60,
    reviews: 3,
    rating: 4.3,
  },
  {
    slug: 'homenest-stainless-steel-water-bottle-1l',
    name: 'HomeNest Stainless Steel Water Bottle 1 L',
    brand: 'homenest',
    cat: 'home-kitchen',
    img: 'kitchen:3',
    short: 'Double-wall insulated: cold for 24 hours, hot for 12.',
    specs: { material: ['stainless-steel'] },
    variants: [
      { o: { color: 'black' }, p: 990, s: 20 },
      { o: { color: 'green' }, p: 990, s: 9 },
    ],
    sold: 40,
    age: 35,
    reviews: 0,
    tags: ['new'],
  },
  {
    slug: 'homenest-wooden-serving-board',
    name: 'HomeNest Wooden Serving Board',
    brand: 'homenest',
    cat: 'home-kitchen',
    img: 'kitchen:4',
    short: 'Solid wood board for serving and chopping.',
    specs: { material: ['wood'] },
    variants: [{ o: { color: 'beige' }, p: 1250, c: 1500, s: 8 }],
    sold: 22,
    age: 80,
    reviews: 2,
    rating: 4.5,
  },
  {
    slug: 'homenest-handwoven-cotton-cushion-cover',
    name: 'HomeNest Handwoven Cotton Cushion Cover 16 × 16 in',
    brand: 'homenest',
    cat: 'home-decor',
    img: 'decor:1,2',
    short: 'Handwoven cotton cover with a hidden zip.',
    specs: { material: ['cotton'] },
    variants: [
      { o: { color: 'beige' }, p: 550, s: 25 },
      { o: { color: 'green' }, p: 550, s: 14 },
      { o: { color: 'red' }, p: 550, s: 6 },
    ],
    sold: 66,
    age: 100,
    reviews: 5,
    rating: 4.6,
  },
  {
    slug: 'homenest-ceramic-table-vase',
    name: 'HomeNest Ceramic Table Vase',
    brand: 'homenest',
    cat: 'home-decor',
    img: 'decor:3,4',
    short: 'Matte-glazed vase for fresh or dried flowers.',
    specs: { material: ['ceramic'] },
    variants: [
      { o: { color: 'white' }, p: 1450, c: 1650, s: 1 },
      { o: { color: 'blue' }, p: 1450, c: 1650, s: 0 },
    ],
    sold: 18,
    age: 15,
    reviews: 1,
    rating: 5,
    tags: ['new'],
  },
];

function optionLabel(code: string, value: string): string {
  return attributeByCode.get(code)?.options.find((o) => o.value === value)?.label ?? value;
}

function buildVariants(def: ProductDef, productId: string, images: ImageAsset[]): ProductVariant[] {
  const prefix = def.slug
    .split('-')
    .slice(0, 4)
    .map((w) => w[0])
    .join('')
    .toUpperCase();

  return def.variants.map((v, index): ProductVariant => {
    const entries = Object.entries(v.o);
    const attrs: AttributeValue[] = entries.map(([code, value]) => ({
      attributeId: attributeIdOf(code),
      optionIds: [optionIdOf(code, value)],
    }));
    return {
      id: mockId(`variant:${def.slug}:${index}`),
      productId,
      sku: [
        prefix,
        ...entries.map(([, value]) => value.toUpperCase()),
        String(index + 1).padStart(2, '0'),
      ].join('-'),
      name: entries.length
        ? entries.map(([code, value]) => optionLabel(code, value)).join(' / ')
        : 'Default',
      price: tk(v.p),
      compareAtPrice: v.c ? tk(v.c) : null,
      stock: v.s,
      attributes: attrs,
      ...(v.i !== undefined && images[v.i] ? { image: images[v.i] } : {}),
      isDefault: index === 0,
      position: index,
    };
  });
}

function buildImages(def: ProductDef) {
  const [kind, indices = '1'] = def.img.split(':');
  return indices
    .split(',')
    .map((n, i) =>
      mockImage(
        'products',
        `${kind}-${n}.webp`,
        i === 0 ? def.name : `${def.name} — image ${i + 1}`,
      ),
    );
}

const allReviews: Review[] = [];

export const products: Product[] = defs.map((def) => {
  const id = mockId(`product:${def.slug}`);
  const reviews = generateReviews(id, def.slug, def.reviews, def.rating ?? 4.5);
  allReviews.push(...reviews);
  const approved = reviews.filter((r) => r.status === 'approved');
  const ratingAverage = approved.length
    ? Math.round((approved.reduce((sum, r) => sum + r.rating, 0) / approved.length) * 10) / 10
    : 0;

  const [kind = 'food'] = def.img.split(':');
  const createdAt = daysAgo(def.age);
  const images = buildImages(def);

  return {
    id,
    slug: def.slug,
    name: def.name,
    shortDescription: def.short,
    description: `${def.short}\n\n${KIND_COPY[kind] ?? ''}`.trim(),
    categoryId: categoryIdOf(def.cat),
    brandId: def.brand ? brandIdOf(def.brand) : null,
    images,
    attributes: Object.entries(def.specs ?? {}).map(([code, values]) => ({
      attributeId: attributeIdOf(code),
      optionIds: values.map((value) => optionIdOf(code, value)),
    })),
    variants: buildVariants(def, id, images),
    tags: def.tags ?? [],
    ratingAverage,
    ratingCount: approved.length,
    soldCount: def.sold,
    isFeatured: def.featured ?? false,
    status: def.status ?? 'active',
    createdAt,
    updatedAt: createdAt,
  };
});

export const reviews: Review[] = allReviews;
