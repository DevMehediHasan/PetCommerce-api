// Copied from the frontend repo (src/mocks/blog.ts) so the seed reproduces the mock shop exactly.
// Keep in sync by hand when the frontend mocks change. Seed data only — never imported by src/.

import type { BlogAuthor, BlogCategory, BlogPost } from '../../../../src/contract/types/index.js';

import { products } from './products.js';
import { MOCK_ANCHOR, mockId } from './utils.js';

/*
 * Mock blog (stand-in for the CMS / backend). `contentHtml` is HTML as a CMS would deliver it —
 * UNTRUSTED, it is sanitized before rendering. One post deliberately contains markup that the
 * sanitizer must strip (inline handler, script, iframe, javascript: link).
 */

const category = (slug: string, name: string, description: string): BlogCategory => ({
  id: mockId(`blog-category:${slug}`),
  slug,
  name,
  description,
});

export const blogCategories: BlogCategory[] = [
  category('dog-care', 'Dog care', 'Everyday care, grooming and wellbeing for dogs.'),
  category('cat-care', 'Cat care', 'Keeping indoor and outdoor cats healthy and happy.'),
  category('nutrition', 'Nutrition', 'Choosing and serving the right food at every age.'),
  category('training', 'Training', 'Positive, practical training for pets and owners.'),
  category('health', 'Health', 'Vaccines, parasites and knowing when to see a vet.'),
  category('fish-and-birds', 'Fish & birds', 'Aquarium and bird keeping basics.'),
];

const authors: Record<string, BlogAuthor> = {
  vet: { name: 'Dr. Nusrat Jahan', title: 'Veterinarian, Dhaka', avatar: null },
  trainer: { name: 'Tanvir Ahmed', title: 'Dog trainer', avatar: null },
  team: { name: 'PetShop BD Team', title: null, avatar: null },
};

const productId = (slug: string) => {
  const product = products.find((p) => p.slug === slug);
  if (!product) throw new Error(`blog mock: unknown product ${slug}`);
  return product.id;
};

const words = (html: string) =>
  html
    .replace(/<[^>]+>/g, ' ')
    .split(/\s+/)
    .filter(Boolean).length;

interface PostInput {
  slug: string;
  title: string;
  excerpt: string;
  category: string;
  author: keyof typeof authors;
  daysAgo: number;
  cover: number;
  tags: string[];
  products: string[];
  html: string;
}

function post(input: PostInput): BlogPost {
  const cat = blogCategories.find((c) => c.slug === input.category)!;
  const publishedAt = new Date(MOCK_ANCHOR - input.daysAgo * 86_400_000).toISOString();
  return {
    id: mockId(`blog:${input.slug}`),
    slug: input.slug,
    title: input.title,
    excerpt: input.excerpt,
    cover: {
      url: `/mock/blog/cover-${input.cover}.webp`,
      alt: input.title,
      width: 1200,
      height: 630,
    },
    category: { id: cat.id, slug: cat.slug, name: cat.name },
    publishedAt,
    updatedAt: publishedAt,
    readingMinutes: Math.max(1, Math.round(words(input.html) / 200)),
    author: authors[input.author]!,
    contentHtml: input.html.trim(),
    tags: input.tags,
    productIds: input.products.map(productId),
    seo: null,
  };
}

export const blogPosts: BlogPost[] = [
  post({
    slug: 'choosing-the-right-dry-food-for-your-dog',
    title: 'How to choose the right dry food for your dog',
    excerpt:
      'Size, age and activity level matter more than the brand. Here is a simple checklist for picking a kibble your dog will thrive on.',
    category: 'nutrition',
    author: 'vet',
    daysAgo: 2,
    cover: 2,
    tags: ['dog food', 'nutrition', 'puppy'],
    products: [
      'royal-canin-mini-adult-dry-dog-food',
      'royal-canin-maxi-puppy-dry-dog-food',
      'pedigree-adult-chicken-vegetables-dry-dog-food',
      'drools-puppy-starter-chicken-egg-dry-dog-food',
    ],
    html: `
<p>Walk into any pet shop and you will see dozens of dog food bags. Most of them are perfectly fine — the trick is matching the food to <strong>your</strong> dog. Start with three questions: how old is your dog, how big will it get, and how active is it?</p>
<h2>1. Match the life stage</h2>
<p>Puppies need more protein, calcium and calories than adult dogs. Feed a <em>puppy</em> formula until about 12 months for small breeds and up to 18–24 months for large breeds. Senior dogs (7+ years) do better on food with fewer calories and added joint support.</p>
<h2>2. Match the size</h2>
<p>Small-breed kibble has smaller pieces and more energy per bite; large-breed formulas control growth to protect joints. If you have a Spitz or a Pug, a "mini" formula is usually the right choice. For a German Shepherd or Labrador puppy, choose a "maxi" or large-breed puppy food.</p>
<h3>How much to feed</h3>
<p>Use the feeding table on the bag as a starting point, then adjust. You should be able to feel the ribs without pressing hard. Weigh the food — a kitchen scale is more accurate than a cup.</p>
<h2>3. Read the label</h2>
<ul>
  <li>A named animal protein (chicken, lamb, fish) should be the first ingredient.</li>
  <li>Look for "complete and balanced" — it means no extra supplements are needed.</li>
  <li>Avoid frequent brand switching; each change can upset the stomach.</li>
</ul>
<h2>Switching foods safely</h2>
<p>Change over 7 days: 25% new food for two days, then 50%, then 75%, then 100%. If you see loose stools, slow down.</p>
<blockquote>Fresh water should always be available, especially in Bangladesh's hot and humid months.</blockquote>
<p>Not sure where to start? Browse our <a href="/c/dog">dog food range</a> or ask us on WhatsApp — we are happy to help.</p>`,
  }),
  post({
    slug: 'summer-heat-safety-tips-for-dogs-in-bangladesh',
    title: 'Summer heat: keeping your dog safe in Bangladesh',
    excerpt:
      'Heatstroke can happen in minutes. Learn the warning signs and the simple daily habits that keep dogs cool from April to September.',
    category: 'dog-care',
    author: 'vet',
    daysAgo: 6,
    cover: 1,
    tags: ['summer', 'heatstroke', 'dog care'],
    products: ['pawco-orthopedic-memory-foam-calming-donut-dog-bed', 'kong-classic-dog-toy'],
    html: `
<p>Dogs cool down mainly by panting, which works poorly when the air is hot and humid. Flat-faced breeds (Pugs, Shih Tzus), puppies, seniors and overweight dogs are most at risk.</p>
<h2>Warning signs of heatstroke</h2>
<ul>
  <li>Heavy, noisy panting and thick drool</li>
  <li>Bright red gums or tongue</li>
  <li>Weakness, stumbling or vomiting</li>
</ul>
<p><strong>What to do:</strong> move the dog into shade, wet the body with cool (not ice-cold) water, offer small sips of water and call your vet straight away.</p>
<h2>Daily habits that help</h2>
<ol>
  <li>Walk early in the morning or after sunset. Test the road with your hand — if it is too hot for you, it is too hot for paws.</li>
  <li>Keep two water bowls in different rooms and refill them often.</li>
  <li>Never leave a dog in a parked car, not even for five minutes.</li>
  <li>Give frozen treats: stuff a rubber toy with wet food and freeze it overnight.</li>
</ol>
<h3>Grooming in summer</h3>
<p>Brushing removes the dead undercoat and helps air move through the fur. Do not shave double-coated breeds to the skin — the coat also protects against sunburn.</p>`,
  }),
  post({
    slug: 'indoor-cat-enrichment-ideas',
    title: '10-minute enrichment ideas for indoor cats',
    excerpt:
      'Bored cats scratch furniture and overeat. These quick play and environment ideas keep apartment cats active and calm.',
    category: 'cat-care',
    author: 'team',
    daysAgo: 9,
    cover: 4,
    tags: ['cats', 'play', 'apartment'],
    products: [
      'pawco-feather-teaser-wand-cat-toy',
      'pawco-cardboard-cat-scratcher-lounge',
      'catnip-plush-mouse-toy-3-pack',
    ],
    html: `
<p>Most cats in Dhaka live indoors, which keeps them safe — but they still need to hunt, climb and scratch. Ten minutes of the right play twice a day makes a big difference.</p>
<h2>Play like a hunt</h2>
<p>Move a wand toy like prey: hide it behind a chair, let it "escape", then let your cat catch it. Always end with a catch and a small treat so the hunt feels complete.</p>
<h2>Give them height</h2>
<p>Cats feel safer when they can watch from above. A cleared bookshelf or a window perch works as well as an expensive cat tree.</p>
<h2>Scratching is normal</h2>
<ul>
  <li>Place a scratcher next to the furniture they already scratch.</li>
  <li>Rub a little catnip on it to attract them.</li>
  <li>Reward every time they use it.</li>
</ul>
<h3>Rotate the toys</h3>
<p>Keep only three toys out at a time and swap them every week. Old toys become "new" again.</p>`,
  }),
  post({
    slug: 'kitten-feeding-guide-first-year',
    title: 'Kitten feeding guide: the first 12 months',
    excerpt:
      'How often to feed, wet or dry, and when to switch to adult food — a month-by-month guide for new kitten parents.',
    category: 'nutrition',
    author: 'vet',
    daysAgo: 13,
    cover: 5,
    tags: ['kitten', 'cat food', 'nutrition'],
    products: [
      'me-o-kitten-ocean-fish-dry-cat-food',
      'whiskas-tuna-in-jelly-wet-cat-food-pouch',
      'drools-cat-multivitamin-syrup',
    ],
    html: `
<p>Kittens grow fast: they reach most of their adult size by six months. Their food has to supply more protein and energy than adult cat food.</p>
<h2>How often</h2>
<table>
  <thead><tr><th>Age</th><th>Meals per day</th></tr></thead>
  <tbody>
    <tr><td>2–3 months</td><td>4</td></tr>
    <tr><td>3–6 months</td><td>3</td></tr>
    <tr><td>6–12 months</td><td>2–3</td></tr>
  </tbody>
</table>
<h2>Wet, dry or both?</h2>
<p>A mix works well: dry food for the teeth and convenience, wet food for extra water. Cats naturally drink little, so moisture from food helps the kidneys.</p>
<h2>Foods to avoid</h2>
<ul>
  <li>Cow's milk — most cats are lactose intolerant.</li>
  <li>Raw fish every day — it can cause vitamin B1 deficiency.</li>
  <li>Onion, garlic and chocolate.</li>
</ul>
<p>Switch to adult food at around 12 months, gradually over a week.</p>`,
  }),
  post({
    slug: 'house-training-a-puppy',
    title: 'House training a puppy in two weeks',
    excerpt:
      'Consistency beats punishment. A simple schedule, the right rewards and how to handle accidents without stress.',
    category: 'training',
    author: 'trainer',
    daysAgo: 17,
    cover: 8,
    tags: ['puppy', 'training', 'toilet training'],
    products: ['drools-chicken-jerky-strips-dog-treats', 'pedigree-dentastix-small-dogs'],
    html: `
<p>Puppies can hold their bladder for about one hour per month of age. A three-month-old puppy therefore needs a toilet break every three hours — and right after waking, eating and playing.</p>
<h2>The schedule</h2>
<ol>
  <li>First thing in the morning, take the puppy to the same spot.</li>
  <li>Wait quietly. When it goes, say a cue word ("toilet") and reward immediately.</li>
  <li>Repeat after every meal, nap and play session, and last thing at night.</li>
</ol>
<h2>Rewards that work</h2>
<p>Use a tiny, very tasty treat that the puppy only gets for toileting outside. Praise in a happy voice. Timing matters: reward within two seconds.</p>
<h2>Accidents happen</h2>
<p>Never scold — the puppy learns to hide, not to wait. Clean with an enzyme cleaner so the smell does not invite a repeat, and shorten the time between breaks.</p>
<blockquote>Most puppies are reliably house trained in 2–4 weeks with a consistent routine.</blockquote>`,
  }),
  post({
    slug: 'dog-vaccination-schedule-bangladesh',
    title: 'Dog vaccination schedule: what and when',
    excerpt:
      'Rabies, parvo, distemper — which vaccines your dog needs in Bangladesh, at what age, and how often to boost them.',
    category: 'health',
    author: 'vet',
    daysAgo: 21,
    cover: 5,
    tags: ['vaccines', 'health', 'puppy'],
    products: ['drools-absolute-calcium-bone-tablets'],
    html: `
<p>Vaccines protect your dog against diseases that are common in Bangladesh and often fatal. Always follow your vet's advice — this guide is a general overview.</p>
<h2>Core vaccines</h2>
<ul>
  <li><strong>DHPPi</strong> (distemper, hepatitis, parvovirus, parainfluenza): at 6–8 weeks, then every 3–4 weeks until 16 weeks.</li>
  <li><strong>Rabies</strong>: from 12 weeks, then every year as required by your vet.</li>
  <li><strong>Leptospirosis</strong>: recommended in flood-prone areas, yearly.</li>
</ul>
<h2>Deworming and parasites</h2>
<p>Deworm puppies every two weeks until 12 weeks, monthly until six months, then every three months. Use tick and flea prevention all year round.</p>
<h3>Keep a record</h3>
<p>Ask your vet for a vaccination card and bring it to every visit. Many boarding and grooming services ask to see it.</p>`,
  }),
  post({
    slug: 'setting-up-your-first-aquarium',
    title: 'Setting up your first aquarium the right way',
    excerpt:
      "Cycling the tank, choosing hardy fish and the weekly routine that keeps water clear — a beginner's guide.",
    category: 'fish-and-birds',
    author: 'team',
    daysAgo: 26,
    cover: 3,
    tags: ['aquarium', 'fish', 'beginners'],
    products: [
      'tetramin-tropical-flakes',
      'tetra-aquasafe-water-conditioner',
      'pawco-silent-aquarium-air-pump',
    ],
    html: `
<p>Most new aquarium fish die in the first month because the tank was not ready. Good bacteria need time to grow and break down fish waste.</p>
<h2>Cycle the tank first</h2>
<ol>
  <li>Fill the tank with tap water treated with a water conditioner.</li>
  <li>Run the filter and air pump for 7–14 days before adding fish.</li>
  <li>Add a few hardy fish first, then more over the following weeks.</li>
</ol>
<h2>Good beginner fish</h2>
<p>Guppies, platies, mollies and zebra danios cope well with small mistakes. Goldfish need much more space than most people think and do best in a large tank of their own.</p>
<h2>Weekly routine</h2>
<ul>
  <li>Change 20–25% of the water with conditioned water.</li>
  <li>Feed only what the fish eat in two minutes, once or twice a day.</li>
  <li>Rinse the filter sponge in old tank water, never under the tap.</li>
</ul>
<!-- Sanitizer test: everything below this line except the text must be stripped. -->
<p onclick="alert('x')">Need help choosing equipment? <a href="javascript:alert(1)">Ask us</a>.</p>
<script>alert("not allowed")</script>
<iframe src="https://example.com"></iframe>`,
  }),
  post({
    slug: 'budgie-care-basics',
    title: 'Budgie care basics for new owners',
    excerpt: 'Cage size, diet beyond seeds, and how to tell a happy budgie from a stressed one.',
    category: 'fish-and-birds',
    author: 'team',
    daysAgo: 31,
    cover: 6,
    tags: ['birds', 'budgie'],
    products: [
      'vitapol-economic-food-for-budgies',
      'pawco-bird-cage-medium-perches-feeders',
      'vitapol-vitamin-drops-for-birds',
    ],
    html: `
<p>Budgies are social, curious and easy to keep — but they need more than a bowl of seeds.</p>
<h2>The cage</h2>
<p>Choose a cage that is wider than it is tall, so they can fly from side to side. Bar spacing should be 1–1.2 cm. Add perches of different thickness to keep their feet healthy.</p>
<h2>Diet</h2>
<ul>
  <li>A good seed mix as the base.</li>
  <li>Fresh vegetables every day: spinach, carrot, cucumber.</li>
  <li>Avoid avocado, chocolate and salty food.</li>
</ul>
<h2>Signs of a happy budgie</h2>
<p>Chirping, preening, playing with toys and eating well. A budgie that sits fluffed up for hours, with closed eyes, may be ill — see an avian vet.</p>`,
  }),
  post({
    slug: 'how-to-bathe-a-dog-at-home',
    title: 'How to bathe your dog at home (without the drama)',
    excerpt:
      'How often to bathe, which shampoo to use, and a step-by-step routine that makes bath time easier for both of you.',
    category: 'dog-care',
    author: 'trainer',
    daysAgo: 38,
    cover: 7,
    tags: ['grooming', 'dog care'],
    products: ['natural-neem-dog-shampoo', 'pawco-double-sided-grooming-brush'],
    html: `
<p>Most dogs need a bath every 3–4 weeks. Bathing too often removes natural oils and can cause itchy skin.</p>
<h2>Before the bath</h2>
<p>Brush out tangles first — water makes them tighter. Put a non-slip mat in the bathroom and keep treats within reach.</p>
<h2>Step by step</h2>
<ol>
  <li>Use lukewarm water and wet the coat from the neck down.</li>
  <li>Use a dog shampoo; human shampoo is too harsh for their skin.</li>
  <li>Keep water and soap away from the eyes and ears.</li>
  <li>Rinse thoroughly — leftover shampoo causes itching.</li>
  <li>Towel dry, then let the dog shake. Dry long coats fully to prevent fungal infections in humid weather.</li>
</ol>
<h3>Make it positive</h3>
<p>Short sessions, calm voice, lots of rewards. After a few baths most dogs accept the routine.</p>`,
  }),
  post({
    slug: 'choosing-cat-litter',
    title: 'Clumping, silica or natural? Choosing a cat litter',
    excerpt:
      'The right litter keeps your home fresh and your cat happy to use the box. We compare the common types.',
    category: 'cat-care',
    author: 'team',
    daysAgo: 45,
    cover: 10,
    tags: ['cats', 'litter'],
    products: ['me-o-clumping-cat-litter-lavender', 'pawco-silica-crystal-cat-litter'],
    html: `
<p>Cats are picky about their toilet. If they suddenly avoid the box, the litter is often the reason.</p>
<h2>The main types</h2>
<ul>
  <li><strong>Clumping clay</strong>: forms solid clumps you scoop out daily. Easy to keep clean.</li>
  <li><strong>Silica crystals</strong>: absorb liquid and control odour for weeks; lightweight.</li>
  <li><strong>Natural (tofu, wood)</strong>: biodegradable and low dust.</li>
</ul>
<h2>Litter box rules</h2>
<ol>
  <li>One box per cat, plus one extra.</li>
  <li>Scoop every day and replace the litter fully every 1–2 weeks.</li>
  <li>Place boxes in quiet spots, away from food and water.</li>
</ol>
<p>When changing litter, mix the new type into the old one over a week.</p>`,
  }),
];
