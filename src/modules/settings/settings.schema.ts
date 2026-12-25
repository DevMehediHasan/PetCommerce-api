import { z } from 'zod';

/**
 * Shapes of the `settings` rows (key → jsonb value). seed:base writes the defaults; staff edit
 * them (PUT /admin/settings/:key). The SAME schema parses at runtime and on save, so whatever
 * can be saved can be read. A row that does not match is a server bug (500), never guessed
 * around. Strict: unknown fields are rejected.
 *
 * MONEY IS ALWAYS POISHA (integer): ৳60 = 6000. To catch a value typed in taka by mistake,
 * every amount must be whole taka (a multiple of 100 poisha) and inside a sane range; the error
 * message says so (e.g. 60 → "use 6000 for ৳60").
 */

/** Whole-taka amount in poisha between min and max (both poisha). */
function poisha(min: number, max: number) {
  const taka = (p: number) => `৳${(p / 100).toLocaleString('en-US')}`;
  return z
    .number({ error: 'Must be a number (poisha)' })
    .int({ error: 'Must be whole poisha' })
    .refine((v) => v % 100 === 0, {
      error: (issue) =>
        `Amounts are in poisha and whole taka: ${String(issue.input)} is not. For ৳${String(issue.input)} send ${Number(issue.input) * 100}.`,
    })
    .refine((v) => v >= min && v <= max, {
      error: `Must be between ${min} and ${max} poisha (${taka(min)}–${taka(max)})`,
    });
}
const int = (min: number, max: number) =>
  z
    .number({ error: 'Must be a number' })
    .int({ error: 'Must be a whole number' })
    .min(min, { error: `Must be at least ${min}` })
    .max(max, { error: `Must be at most ${max}` });
const text = (max: number) =>
  z
    .string({ error: 'Must be text' })
    .trim()
    .min(1, { error: 'Required' })
    .max(max, { error: `At most ${max} characters` });

/** A zone fee: free (0) or ৳10–৳1,000. */
const zoneFee = z.union([z.literal(0), poisha(1_000, 100_000)], {
  error: 'Fee in poisha: 0 (free) or 1000–100000 (৳10–৳1,000), whole taka',
});
const zone = z.strictObject({ fee: zoneFee, eta: text(60), label: text(60) });

export const settingsSchemas = {
  shipping: z.strictObject({
    zones: z.strictObject({ inside_dhaka: zone, outside_dhaka: zone }),
    /** Poisha; null = no free shipping. ৳100–৳10,000. */
    freeShippingThreshold: poisha(10_000, 1_000_000).nullable(),
    note: z.string().trim().max(300, { error: 'At most 300 characters' }),
  }),
  orders: z.strictObject({
    maxQuantityPerItem: int(1, 100),
    paymentExpiryMinutes: int(10, 120),
    /** Hoarding guard. Internal: never in GET /settings/public. */
    maxUnpaidOnlineOrders: int(1, 20),
    /** Hoarding guard: pending (unconfirmed) COD orders per phone / per account. Internal. */
    maxPendingCodOrders: int(1, 20),
  }),
  catalog: z.strictObject({
    lowStockThreshold: int(0, 1000),
    newProductDays: int(0, 365),
    pageSize: int(1, 60),
  }),
  returns: z.strictObject({
    returnWindowDays: int(0, 90),
    refundProcessingDays: text(60),
    refundMethods: z.array(text(40)).min(1).max(10),
  }),
} as const;

export const SETTINGS_KEYS = Object.keys(settingsSchemas) as Array<keyof typeof settingsSchemas>;

export type SettingsKey = keyof typeof settingsSchemas;
export type Settings = { [K in SettingsKey]: z.output<(typeof settingsSchemas)[K]> };

/** GET /settings/public — an explicit allow-list; zones expose the fee as `charge` like siteConfig. */
export interface PublicSettings {
  shipping: {
    zones: Record<'inside_dhaka' | 'outside_dhaka', { charge: number; eta: string; label: string }>;
    freeShippingThreshold: number | null;
    note: string;
  };
  orders: { maxQuantityPerItem: number; paymentExpiryMinutes: number };
  catalog: { lowStockThreshold: number; newProductDays: number; pageSize: number };
  returns: { returnWindowDays: number; refundProcessingDays: string; refundMethods: string[] };
}

export function toPublicSettings(settings: Settings): PublicSettings {
  const { shipping, orders, catalog, returns } = settings;
  const zone = (z: Settings['shipping']['zones']['inside_dhaka']) => ({
    charge: z.fee,
    eta: z.eta,
    label: z.label,
  });
  return {
    shipping: {
      zones: {
        inside_dhaka: zone(shipping.zones.inside_dhaka),
        outside_dhaka: zone(shipping.zones.outside_dhaka),
      },
      freeShippingThreshold: shipping.freeShippingThreshold,
      note: shipping.note,
    },
    orders: {
      maxQuantityPerItem: orders.maxQuantityPerItem,
      paymentExpiryMinutes: orders.paymentExpiryMinutes,
    },
    catalog: {
      lowStockThreshold: catalog.lowStockThreshold,
      newProductDays: catalog.newProductDays,
      pageSize: catalog.pageSize,
    },
    returns: {
      returnWindowDays: returns.returnWindowDays,
      refundProcessingDays: returns.refundProcessingDays,
      refundMethods: [...returns.refundMethods],
    },
  };
}
