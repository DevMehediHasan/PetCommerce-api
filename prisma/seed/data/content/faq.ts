// Copied from the frontend repo (src/content/faq.ts) for the pages/FAQ seed.
// Keep in sync by hand when the frontend content changes. Seed data only.

import { siteConfig } from '../site.js';
import { formatPrice } from '../format.js';

/**
 * FAQ content (later: admin / CMS). Answers use the same inline markers as src/content/types.ts
 * (**bold**, [label](href)); the FAQPage JSON-LD gets the plain text.
 */
export interface FaqItem {
  id: string;
  question: string;
  answer: string;
}

export interface FaqCategory {
  id: string;
  title: string;
  items: FaqItem[];
}

const { shipping, policies, contact } = siteConfig;

export const faqCategories: FaqCategory[] = [
  {
    id: 'order',
    title: 'Order',
    items: [
      {
        id: 'how-to-order',
        question: 'How do I place an order?',
        answer:
          "Add products to your cart, open the cart and tap **Checkout**. Enter your name, mobile number and address, choose a payment method and place the order. You don't need an account.",
      },
      {
        id: 'order-confirmation',
        question: 'How do I know my order is confirmed?',
        answer:
          'You see an order number right after placing the order. For cash on delivery we may also call or text you to confirm before dispatch.',
      },
      {
        id: 'change-order',
        question: 'Can I change or cancel my order?',
        answer:
          'While the order is still **Order placed** you can cancel it from [My orders](/account/orders), or call us to change it. Once it is packed or shipped it can no longer be changed.',
      },
      {
        id: 'track-order',
        question: 'How can I track my order?',
        answer:
          'Use [Track order](/track-order) with your order number and the mobile number used for the order, or see the status in your account.',
      },
    ],
  },
  {
    id: 'payment',
    title: 'Payment',
    items: [
      {
        id: 'payment-methods',
        question: 'Which payment methods do you accept?',
        answer: `${siteConfig.paymentMethods.join(', ')}. Cash on delivery is available everywhere in Bangladesh.`,
      },
      {
        id: 'cod-otp',
        question: 'Why do I need a code for cash on delivery?',
        answer:
          "We text a one-time code to make sure the mobile number is correct and the order is genuine. If you are logged in with a verified number, you won't be asked again.",
      },
      {
        id: 'payment-failed',
        question: 'My bKash/Nagad payment failed. Was money taken?',
        answer:
          'Usually not. Your order is kept for 30 minutes so you can try again. If money was taken but the order shows unpaid, contact us with the transaction ID and we will sort it out.',
      },
    ],
  },
  {
    id: 'delivery',
    title: 'Delivery',
    items: [
      {
        id: 'delivery-time',
        question: 'How long does delivery take?',
        answer: `${shipping.zones.inside_dhaka.label}: ${shipping.zones.inside_dhaka.eta}. ${shipping.zones.outside_dhaka.label}: ${shipping.zones.outside_dhaka.eta}. See the [shipping policy](/shipping-policy).`,
      },
      {
        id: 'delivery-charge',
        question: 'How much is the delivery charge?',
        answer: `${formatPrice(shipping.zones.inside_dhaka.charge)} inside Dhaka and ${formatPrice(shipping.zones.outside_dhaka.charge)} outside Dhaka. Delivery is **free** on orders of ${formatPrice(shipping.freeShippingThreshold)} or more.`,
      },
      {
        id: 'delivery-areas',
        question: 'Do you deliver outside Dhaka?',
        answer: 'Yes, to all 64 districts through our courier partners.',
      },
    ],
  },
  {
    id: 'return',
    title: 'Return',
    items: [
      {
        id: 'return-window',
        question: 'Can I return a product?',
        answer: `Yes — unopened items within **${policies.returnWindowDays} days** of delivery. Damaged, wrong or expired items: tell us within 48 hours. See [returns & refunds](/return-policy).`,
      },
      {
        id: 'refund-method',
        question: 'How will I get my refund?',
        answer: `By ${policies.refundMethods.join(', ')}, within ${policies.refundProcessingDays} after we receive and check the item.`,
      },
      {
        id: 'opened-food',
        question: "My pet doesn't like the food. Can I return an opened bag?",
        answer:
          "For hygiene reasons opened food can't be returned, unless it is faulty. Tip: ask us about smaller pack sizes to try a new food first.",
      },
    ],
  },
  {
    id: 'account',
    title: 'Account',
    items: [
      {
        id: 'need-account',
        question: 'Do I need an account to order?',
        answer:
          'No. An account is optional — it saves your addresses, shows your order history and keeps your wishlist on every device.',
      },
      {
        id: 'login',
        question: 'How do I log in?',
        answer:
          'With your mobile number and a one-time code, or with email and password if you have set one in your profile. [Log in](/login)',
      },
      {
        id: 'old-orders',
        question: 'I ordered before creating an account. Where are those orders?',
        answer:
          'Orders placed with the same verified mobile number appear in your order history automatically after you log in.',
      },
      {
        id: 'contact',
        question: 'How can I contact you?',
        answer: `Call [${contact.phoneDisplay}](tel:${contact.phone}) (${contact.supportHours.toLowerCase()}), email [${contact.email}](mailto:${contact.email}) or use the [contact form](/contact).`,
      },
    ],
  },
];

/** Plain text for JSON-LD and search (markers removed). */
export function faqPlainText(text: string) {
  return text.replace(/\*\*(.+?)\*\*/g, '$1').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
}
