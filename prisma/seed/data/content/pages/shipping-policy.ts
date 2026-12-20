// Copied from the frontend repo (src/content/pages/shipping-policy.ts) for the pages/FAQ seed.
// Keep in sync by hand when the frontend content changes. Seed data only.

import { siteConfig } from '../../site.js';
import { formatPrice } from '../../format.js';

import type { StaticPage } from '../types.js';

const { zones, freeShippingThreshold } = siteConfig.shipping;

export const shippingPolicyPage: StaticPage = {
  path: '/shipping-policy',
  title: 'Shipping policy',
  description: `Delivery areas, charges and delivery times for ${siteConfig.name} orders across Bangladesh.`,
  isLegalTemplate: true,
  updatedAt: siteConfig.legal.policiesUpdatedAt,
  blocks: [
    {
      type: 'p',
      text: `We deliver to all 64 districts of Bangladesh through our own riders inside Dhaka and trusted courier partners outside Dhaka.`,
    },
    { type: 'h2', text: 'Delivery charges and times' },
    {
      type: 'ul',
      items: [
        `**${zones.inside_dhaka.label}:** ${formatPrice(zones.inside_dhaka.charge)}, usually ${zones.inside_dhaka.eta}.`,
        `**${zones.outside_dhaka.label}:** ${formatPrice(zones.outside_dhaka.charge)}, usually ${zones.outside_dhaka.eta}.`,
        `**Free delivery** on orders of ${formatPrice(freeShippingThreshold)} or more (after discounts).`,
      ],
    },
    {
      type: 'note',
      text: 'The exact charge is shown at checkout before you place the order. Delivery times are estimates and can be longer during public holidays (Eid, Puja), hartals or severe weather.',
    },
    { type: 'h2', text: 'Order processing' },
    {
      type: 'ol',
      items: [
        'We confirm cash-on-delivery orders by phone or SMS, usually within a few hours.',
        'Orders confirmed before 2:00 PM are normally dispatched the same day (Saturday to Thursday).',
        'You receive an SMS with the courier and tracking number when the parcel is handed over. You can also [track your order](/track-order).',
      ],
    },
    { type: 'h2', text: 'Cash on delivery' },
    {
      type: 'p',
      text: 'Cash on delivery is available everywhere. Please keep the exact amount ready and check the parcel in front of the delivery person. If the outer packaging is damaged, you may refuse the parcel — we will contact you to resend it.',
    },
    { type: 'h2', text: 'Failed delivery' },
    {
      type: 'p',
      text: 'Our delivery partner will call you before arriving. If we cannot reach you after two attempts, the order is returned to us and cancelled. Repeated refusals of cash-on-delivery orders may lead us to ask for advance payment on future orders.',
    },
    { type: 'h2', text: 'Questions' },
    {
      type: 'p',
      text: `Call [${siteConfig.contact.phoneDisplay}](tel:${siteConfig.contact.phone}) or email [${siteConfig.contact.email}](mailto:${siteConfig.contact.email}).`,
    },
  ],
};
