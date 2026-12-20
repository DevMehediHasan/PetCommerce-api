// Copied from the frontend repo (src/mocks/reviews.ts) so the seed reproduces the mock shop exactly.
// Keep in sync by hand when the frontend mocks change. Seed data only — never imported by src/.

import type { ID, Review, ReviewStatus } from '../../../../src/contract/types/index.js';

import { daysAgo, mockId, seededRandom } from './utils.js';

const AUTHORS = [
  'Rakib Hasan',
  'Nusrat Jahan',
  'Tanvir Ahmed',
  'Farzana Akter',
  'Shafiqul Islam',
  'Mehjabin Rahman',
  'Arif Chowdhury',
  'Sadia Islam',
  'Imran Hossain',
  'Tahmina Khatun',
  'রাকিব হাসান',
  'নুসরাত জাহান',
  'Zubair Karim',
  'Lamia Sultana',
  'Hasibul Bashar',
];

const BODIES: Record<number, string[]> = {
  5: [
    'Excellent quality and my pet loves it. Delivery inside Dhaka took just one day.',
    'Genuine product, sealed packaging and fresh expiry date. Will order again.',
    'খুব ভালো মানের পণ্য, আমার বিড়াল খুব পছন্দ করেছে। ডেলিভারিও দ্রুত হয়েছে।',
    'Best price I found in Bangladesh and cash on delivery made it easy.',
  ],
  4: [
    'Good product overall. Packaging could be a little better.',
    'Works as described. Took three days to reach Chattogram, which is fine.',
    'ভালো, তবে দাম একটু বেশি মনে হয়েছে।',
  ],
  3: ['Average. My dog took a few days to get used to it.', 'Okay for the price, nothing special.'],
  2: ['Size was smaller than I expected. Customer support helped me exchange it.'],
  1: ['Received a damaged pack. Support replaced it, but it took a week.'],
};

const TITLES: Record<number, string> = {
  5: 'Highly recommended',
  4: 'Good value',
  3: "It's okay",
  2: 'Not as expected',
  1: 'Disappointed',
};

/**
 * Deterministic reviews for one product. Ratings cluster around `targetRating`.
 * One review is left "pending" (moderation queue) when there are 6+ reviews.
 */
export function generateReviews(
  productId: ID,
  key: string,
  count: number,
  targetRating: number,
): Review[] {
  const random = seededRandom(`reviews:${key}`);
  return Array.from({ length: count }, (_, i): Review => {
    const jitter = random();
    const rating = Math.max(1, Math.min(5, Math.round(targetRating + (jitter - 0.5) * 2.2)));
    const bodies = BODIES[rating] ?? BODIES[5]!;
    const status: ReviewStatus = count >= 6 && i === count - 1 ? 'pending' : 'approved';
    return {
      id: mockId(`review:${key}:${i}`),
      productId,
      userId: random() > 0.3 ? mockId(`user:customer:${i % 7}`) : null,
      authorName: AUTHORS[Math.floor(random() * AUTHORS.length)]!,
      rating,
      ...(random() > 0.4 ? { title: TITLES[rating]! } : {}),
      body: bodies[Math.floor(random() * bodies.length)]!,
      images: [],
      isVerifiedPurchase: random() > 0.25,
      status,
      createdAt: daysAgo(Math.floor(random() * 120) + 1, i),
    };
  });
}
