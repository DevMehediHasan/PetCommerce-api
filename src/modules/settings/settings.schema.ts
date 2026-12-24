import { z } from 'zod';

/**
 * Shapes of the `settings` rows (key → jsonb value). seed:base writes the defaults; admin edits
 * them in B5b. A row that does not match its schema is a server bug (500), never guessed around.
 */

const money = z.number().int().min(0);

const zone = z.object({ fee: money, eta: z.string(), label: z.string() });

export const settingsSchemas = {
  shipping: z.object({
    zones: z.object({ inside_dhaka: zone, outside_dhaka: zone }),
    /** null = no free shipping. */
    freeShippingThreshold: money.nullable(),
    note: z.string(),
  }),
  orders: z.object({
    maxQuantityPerItem: z.number().int().positive(),
    paymentExpiryMinutes: z.number().int().positive(),
    /** Hoarding guard. Internal: never in GET /settings/public. */
    maxUnpaidOnlineOrders: z.number().int().positive(),
    /** Hoarding guard: pending (unconfirmed) COD orders per phone / per account. Internal. */
    maxPendingCodOrders: z.number().int().positive(),
  }),
  catalog: z.object({
    lowStockThreshold: z.number().int().min(0),
    newProductDays: z.number().int().min(0),
    pageSize: z.number().int().positive(),
  }),
  returns: z.object({
    returnWindowDays: z.number().int().min(0),
    refundProcessingDays: z.string(),
    refundMethods: z.array(z.string()),
  }),
} as const;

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
