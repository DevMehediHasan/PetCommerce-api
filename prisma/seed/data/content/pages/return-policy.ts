// Copied from the frontend repo (src/content/pages/return-policy.ts) for the pages/FAQ seed.
// Keep in sync by hand when the frontend content changes. Seed data only.

import { siteConfig } from '../../site.js';

import type { StaticPage } from '../types.js';

const { returnWindowDays, refundProcessingDays, refundMethods } = siteConfig.policies;
const { contact } = siteConfig;

export const returnPolicyPage: StaticPage = {
  path: '/return-policy',
  title: 'Returns & refunds',
  description: `${returnWindowDays}-day return policy and refunds by ${refundMethods.join(', ')} at ${siteConfig.name}.`,
  isLegalTemplate: true,
  updatedAt: siteConfig.legal.policiesUpdatedAt,
  blocks: [
    {
      type: 'p',
      text: `We want you and your pet to be happy with every order. If something is not right, you can return it within **${returnWindowDays} days of delivery**.`,
    },
    { type: 'h2', text: 'What can be returned' },
    {
      type: 'ul',
      items: [
        'Unopened, unused items in their original packaging with the seal intact.',
        'Items that arrived damaged, expired, or different from what you ordered — please tell us within 48 hours of delivery with a photo.',
        'Accessories and toys that have not been used and still have their tags.',
      ],
    },
    { type: 'h2', text: 'What cannot be returned' },
    {
      type: 'ul',
      items: [
        'Opened food, treats, medicines and supplements (for hygiene and safety reasons), unless they are faulty.',
        'Used grooming products, litter and items without original packaging.',
        'Items marked as non-returnable on the product page.',
      ],
    },
    { type: 'h2', text: 'How to return an item' },
    {
      type: 'ol',
      items: [
        `Contact us within ${returnWindowDays} days: call [${contact.phoneDisplay}](tel:${contact.phone}), email [${contact.email}](mailto:${contact.email}) or use the [contact form](/contact). Mention your order number.`,
        'We confirm whether the item can be returned and arrange a pickup, or ask you to send it by courier.',
        'When we receive the item we check it, usually within 2 working days.',
      ],
    },
    {
      type: 'note',
      text: 'If the return is because of our mistake (damaged, wrong or expired item), we cover the return delivery cost. For change-of-mind returns the delivery charge is not refunded.',
    },
    { type: 'h2', text: 'Refunds' },
    {
      type: 'p',
      text: `Once the return is approved, we refund the amount within **${refundProcessingDays}** by ${refundMethods.join(', ')}. Online payments are refunded to the same account where possible; cash-on-delivery orders are refunded by bKash, Nagad or bank transfer to the number or account you give us.`,
    },
    { type: 'h2', text: 'Exchanges' },
    {
      type: 'p',
      text: 'Want a different size or flavour instead? Tell us when you contact us — we will send the replacement once we receive the original item, subject to stock.',
    },
  ],
};
