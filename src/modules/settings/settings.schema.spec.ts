import { describe, expect, it } from 'vitest';

import { settingsSchemas, toPublicSettings } from './settings.schema.js';

const settings = {
  shipping: settingsSchemas.shipping.parse({
    zones: {
      inside_dhaka: { fee: 6000, eta: '1–2 days', label: 'Inside Dhaka' },
      outside_dhaka: { fee: 12000, eta: '3–5 days', label: 'Outside Dhaka' },
    },
    freeShippingThreshold: 300000,
    note: 'note',
  }),
  orders: {
    maxQuantityPerItem: 10,
    paymentExpiryMinutes: 30,
    maxUnpaidOnlineOrders: 2,
    maxPendingCodOrders: 3,
  },
  catalog: { lowStockThreshold: 5, newProductDays: 30, pageSize: 24 },
  returns: { returnWindowDays: 7, refundProcessingDays: '7–10 days', refundMethods: ['bKash'] },
};

describe('toPublicSettings', () => {
  it('exposes the allow-list only, zone fee as `charge`', () => {
    const result = toPublicSettings(settings);
    expect(result.shipping.zones.inside_dhaka).toEqual({
      charge: 6000,
      eta: '1–2 days',
      label: 'Inside Dhaka',
    });
    expect(result.orders).toEqual({ maxQuantityPerItem: 10, paymentExpiryMinutes: 30 });
    expect(JSON.stringify(result)).not.toContain('maxUnpaidOnlineOrders');
    expect(JSON.stringify(result)).not.toContain('maxPendingCodOrders');
    expect(JSON.stringify(result)).not.toContain('"fee"');
  });

  it('does not pass through unknown keys of a settings row', () => {
    const withExtra = { ...settings, catalog: { ...settings.catalog, secret: 1 } as never };
    expect(JSON.stringify(toPublicSettings(withExtra))).not.toContain('secret');
  });
});
