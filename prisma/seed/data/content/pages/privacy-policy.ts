// Copied from the frontend repo (src/content/pages/privacy-policy.ts) for the pages/FAQ seed.
// Keep in sync by hand when the frontend content changes. Seed data only.

import { siteConfig } from '../../site.js';

import type { StaticPage } from '../types.js';

const { legal, contact, name } = siteConfig;

export const privacyPolicyPage: StaticPage = {
  path: '/privacy-policy',
  title: 'Privacy policy',
  description: `How ${name} collects, uses and protects your personal information.`,
  isLegalTemplate: true,
  updatedAt: legal.policiesUpdatedAt,
  blocks: [
    {
      type: 'p',
      text: `This policy explains how ${legal.companyName} ("${name}", "we") handles your personal information when you use our website and services.`,
    },
    { type: 'h2', text: 'Information we collect' },
    {
      type: 'ul',
      items: [
        '**Contact and delivery details:** name, mobile number, email (optional) and delivery address.',
        '**Account information:** saved addresses, order history, wishlist and pet profiles you choose to add.',
        '**Order and payment information:** items ordered and payment status. Card, bKash and Nagad payments are processed by the payment provider — we never see or store your card number or PIN.',
        '**Technical information:** device and browser type and pages visited, to keep the site secure and working.',
      ],
    },
    { type: 'h2', text: 'How we use it' },
    {
      type: 'ul',
      items: [
        'To process, deliver and support your orders, including SMS and phone updates.',
        'To verify your phone number with one-time codes and to prevent fraud.',
        'To improve our products, website and service.',
        'To send offers only if you have agreed to receive them. You can opt out at any time.',
      ],
    },
    { type: 'h2', text: 'Sharing' },
    {
      type: 'p',
      text: 'We share only what is needed with delivery partners (name, phone, address), payment providers and SMS providers. We do not sell your personal information. We may disclose information when required by Bangladeshi law.',
    },
    { type: 'h2', text: 'Cookies and local storage' },
    {
      type: 'p',
      text: "We use a secure session cookie to keep you logged in, and store your cart, wishlist and theme preference in your browser. We do not store your phone number or address in your browser's long-term storage.",
    },
    { type: 'h2', text: 'Security and retention' },
    {
      type: 'p',
      text: 'Data is sent over encrypted connections (HTTPS) and access is limited to staff who need it. We keep order records as long as required for accounting and legal purposes, and other data until you ask us to delete it.',
    },
    { type: 'h2', text: 'Your choices' },
    {
      type: 'p',
      text: `You can view and update your details in [your account](/account). To request a copy or deletion of your data, email [${contact.email}](mailto:${contact.email}).`,
    },
    { type: 'h2', text: 'Contact' },
    {
      type: 'p',
      text: `${legal.companyName}, ${contact.address}. Trade licence: ${legal.tradeLicense}.`,
    },
  ],
};
