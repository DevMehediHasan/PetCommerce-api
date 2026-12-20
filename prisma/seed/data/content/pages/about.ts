// Copied from the frontend repo (src/content/pages/about.ts) for the pages/FAQ seed.
// Keep in sync by hand when the frontend content changes. Seed data only.

import { siteConfig } from '../../site.js';

import type { StaticPage } from '../types.js';

const { name, contact } = siteConfig;

export const aboutPage: StaticPage = {
  path: '/about',
  title: `About ${name}`,
  description: `${name} is an online shop for pet food, toys, accessories and care products, delivering across Bangladesh with cash on delivery.`,
  intro: 'Pet parents ourselves, building the shop we always wanted in Bangladesh.',
  blocks: [
    {
      type: 'p',
      text: `${name} started with a simple frustration: finding genuine pet food in Bangladesh meant visiting several markets, checking expiry dates on dusty bags and hoping the product was not a copy. We wanted one place where pet parents could order with confidence and get it delivered to their door.`,
    },
    { type: 'h2', text: 'What we stand for' },
    {
      type: 'ul',
      items: [
        '**Genuine products only.** We buy from brand distributors and authorised importers, and we check every batch for expiry dates.',
        '**Honest prices.** The price you see is the price you pay — delivery charges are shown before you order.',
        '**Cash on delivery everywhere.** Pay when you receive the parcel, anywhere in the 64 districts.',
        `**Easy returns.** Changed your mind? Return unopened items within ${siteConfig.policies.returnWindowDays} days.`,
      ],
    },
    { type: 'h2', text: 'Delivery across Bangladesh' },
    {
      type: 'p',
      text: `Orders inside Dhaka usually arrive in ${siteConfig.shipping.zones.inside_dhaka.eta}; the rest of the country in ${siteConfig.shipping.zones.outside_dhaka.eta}. See our [shipping policy](/shipping-policy) for charges and details.`,
    },
    { type: 'h2', text: 'Talk to us' },
    {
      type: 'p',
      text: `Questions about a product or your pet's diet? Call [${contact.phoneDisplay}](tel:${contact.phone}) (${contact.supportHours.toLowerCase()}), email [${contact.email}](mailto:${contact.email}) or use our [contact form](/contact).`,
    },
  ],
};
