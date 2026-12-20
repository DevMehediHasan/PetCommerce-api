// Copied from the frontend repo (src/content/pages/terms.ts) for the pages/FAQ seed.
// Keep in sync by hand when the frontend content changes. Seed data only.

import { siteConfig } from '../../site.js';

import type { StaticPage } from '../types.js';

const { legal, contact, name, policies } = siteConfig;

export const termsPage: StaticPage = {
  path: '/terms',
  title: 'Terms & conditions',
  description: `Terms of use and sale for orders placed with ${name}.`,
  isLegalTemplate: true,
  updatedAt: legal.policiesUpdatedAt,
  blocks: [
    {
      type: 'p',
      text: `These terms apply to your use of this website and to orders placed with ${legal.companyName} (trade licence ${legal.tradeLicense}). By placing an order you agree to them.`,
    },
    { type: 'h2', text: 'Orders' },
    {
      type: 'ul',
      items: [
        'An order is a request to buy. It is accepted when we confirm it by phone, SMS or email.',
        'We may cancel an order if an item is out of stock, the price was clearly wrong, or the order looks fraudulent. If you have paid, we refund in full.',
        `Each customer may order up to ${siteConfig.orderLimits.maxQuantityPerItem} units of one item per order.`,
      ],
    },
    { type: 'h2', text: 'Prices and payment' },
    {
      type: 'p',
      text: 'Prices are in Bangladeshi Taka (৳) and include VAT where applicable. The final amount, including delivery charge and discounts, is calculated by our system when you place the order and shown on the confirmation. We accept cash on delivery, bKash, Nagad and cards.',
    },
    { type: 'h2', text: 'Coupons and offers' },
    {
      type: 'p',
      text: 'Coupons have their own conditions (minimum order, validity, one per order) and cannot be exchanged for cash. Flash sale prices apply only during the sale and while stock lasts.',
    },
    { type: 'h2', text: 'Delivery, returns and refunds' },
    {
      type: 'p',
      text: `Delivery is covered by our [shipping policy](/shipping-policy). Returns are accepted within ${policies.returnWindowDays} days as described in our [returns & refunds policy](/return-policy).`,
    },
    { type: 'h2', text: 'Product information' },
    {
      type: 'p',
      text: 'We try to show products, ingredients and images accurately, but packaging may change. Feeding guides and articles are general information and are not a substitute for advice from your veterinarian.',
    },
    { type: 'h2', text: 'Accounts' },
    {
      type: 'p',
      text: 'Keep your login details private. You are responsible for activity on your account. We may suspend accounts used for fraud or abuse.',
    },
    { type: 'h2', text: 'Liability and law' },
    {
      type: 'p',
      text: 'Our liability for any order is limited to the amount paid for that order, as far as the law allows. These terms are governed by the laws of Bangladesh, and the courts of Dhaka have jurisdiction.',
    },
    { type: 'h2', text: 'Contact' },
    {
      type: 'p',
      text: `${legal.companyName}, ${contact.address}. Phone [${contact.phoneDisplay}](tel:${contact.phone}), email [${contact.email}](mailto:${contact.email}).`,
    },
  ],
};
