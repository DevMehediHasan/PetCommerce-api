import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { SETTINGS_KEYS, settingsSchemas, toPublicSettings } from './settings.schema.js';

/** src/modules */
const SRC = join(dirname(fileURLToPath(import.meta.url)), '..');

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

describe('settings schemas', () => {
  it('cover exactly the keys seed:base writes, and every default parses', async () => {
    const { DEFAULT_SETTINGS } = await import('../../../prisma/seed/base.js');
    expect(Object.keys(DEFAULT_SETTINGS).sort()).toEqual(SETTINGS_KEYS.slice().sort());
    for (const key of SETTINGS_KEYS) {
      expect(settingsSchemas[key].safeParse(DEFAULT_SETTINGS[key]).success, key).toBe(true);
    }
  });

  it('cover every key the code reads at runtime (settings.get / settingsService.get)', async () => {
    const files = await readdir(join(SRC, '..'), { recursive: true });
    const read = new Set<string>();
    for (const file of files) {
      if (!file.endsWith('.ts') || file.endsWith('.spec.ts') || file.includes('generated'))
        continue;
      const source = await readFile(join(SRC, '..', file), 'utf8');
      for (const m of source.matchAll(/settings(?:Service)?\.get\('([A-Za-z]+)'\)/g))
        read.add(m[1]!);
    }
    expect(read.size).toBeGreaterThan(0);
    for (const key of read) expect(SETTINGS_KEYS, key).toContain(key);
    // Every field the hoarding guards and checkout read exists in the schema.
    expect(Object.keys(settingsSchemas.orders.shape).sort()).toEqual([
      'maxPendingCodOrders',
      'maxQuantityPerItem',
      'maxUnpaidOnlineOrders',
      'paymentExpiryMinutes',
    ]);
  });

  const fields = (r: { success: boolean; error?: { issues: Array<{ path: PropertyKey[] }> } }) =>
    r.error?.issues.map((i) => i.path.join('.')) ?? [];

  it('money is whole-taka poisha inside sane bounds (a taka value typed by mistake fails)', () => {
    const shipping = settings.shipping;
    const withFee = (fee: unknown) =>
      settingsSchemas.shipping.safeParse({
        ...shipping,
        zones: { ...shipping.zones, inside_dhaka: { ...shipping.zones.inside_dhaka, fee } },
      });
    expect(withFee(0).success).toBe(true);
    expect(withFee(6000).success).toBe(true);
    for (const bad of [60, 6050, -100, 100_100, '6000', null, 60.5]) {
      expect(withFee(bad).success, String(bad)).toBe(false);
    }
    expect(JSON.stringify(withFee(60).error?.issues)).toMatch(/poisha/);
    const withThreshold = (freeShippingThreshold: unknown) =>
      settingsSchemas.shipping.safeParse({ ...shipping, freeShippingThreshold });
    expect(withThreshold(null).success).toBe(true);
    expect(withThreshold(200_000).success).toBe(true);
    // 2000 meant as ৳2,000 is ৳20 in poisha: below the ৳100 minimum.
    for (const bad of [2000, 0, 1_000_100, 200_050]) {
      expect(withThreshold(bad).success, String(bad)).toBe(false);
    }
  });

  it('limits, text and unknown fields', () => {
    const orders = settings.orders;
    for (const [field, value] of [
      ['paymentExpiryMinutes', 0],
      ['paymentExpiryMinutes', 121],
      ['maxQuantityPerItem', 0],
      ['maxQuantityPerItem', 101],
      ['maxPendingCodOrders', 0],
      ['maxPendingCodOrders', 21],
      ['maxUnpaidOnlineOrders', 'two'],
    ] as const) {
      const r = settingsSchemas.orders.safeParse({ ...orders, [field]: value });
      expect(fields(r), `${field}=${String(value)}`).toEqual([field]);
    }
    const extra = settingsSchemas.orders.safeParse({ ...orders, surprise: 1 });
    expect(extra.success).toBe(false);
    const label = settingsSchemas.shipping.safeParse({
      ...settings.shipping,
      zones: {
        ...settings.shipping.zones,
        outside_dhaka: { ...settings.shipping.zones.outside_dhaka, label: 'x'.repeat(61) },
      },
    });
    expect(fields(label)).toEqual(['zones.outside_dhaka.label']);
  });
});
