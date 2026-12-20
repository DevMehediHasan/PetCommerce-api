// Subset of the frontend's src/config/site.ts used by the copied mocks/content and by the default
// settings in seed:base. Money in poisha.

export const siteConfig = {
  name: 'PetShop BD',
  contact: {
    // Placeholders — replace with real details before launch (frontend site.ts too).
    phone: '+8801700000000',
    phoneDisplay: '01700-000000',
    email: 'support@example.com',
    address: 'House 00, Road 00, Dhanmondi, Dhaka 1205, Bangladesh',
    supportHours: 'Every day, 9:00 AM – 9:00 PM',
  },
  legal: {
    companyName: 'PetShop BD Ltd.',
    tradeLicense: 'TRAD/DNCC/000000/2026',
    tin: '000000000000',
    policiesUpdatedAt: '2026-12-01',
  },
  shipping: {
    zones: {
      inside_dhaka: { charge: 6_000, eta: '1–2 days', label: 'Inside Dhaka' },
      outside_dhaka: { charge: 12_000, eta: '3–5 days', label: 'Outside Dhaka' },
    },
    freeShippingThreshold: 200_000,
    note: 'Delivery charge is confirmed at checkout. Cash on delivery available nationwide.',
  },
  catalog: { lowStockThreshold: 5, pageSize: 24 },
  orderLimits: { maxQuantityPerItem: 10 },
  paymentMethods: ['Cash on Delivery', 'bKash', 'Nagad', 'Card'],
  policies: {
    returnWindowDays: 7,
    refundProcessingDays: '7–10 working days',
    refundMethods: ['bKash', 'Nagad', 'bank transfer'],
  },
} as const;
