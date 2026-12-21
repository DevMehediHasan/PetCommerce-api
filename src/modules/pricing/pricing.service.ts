import { Injectable, Module } from '@nestjs/common';

import type { CartLine, CartQuote, ShippingZone } from '../../contract/types/index.js';
import { type Clock, InjectClock } from '../../core/time/clock.js';
import { CatalogModule } from '../catalog/catalog.module.js';
import { type PricingVariant, ProductsService } from '../catalog/products.service.js';
import { CouponsModule, CouponsService } from '../coupons/coupons.service.js';
import { SettingsModule } from '../settings/settings.module.js';
import { SettingsService } from '../settings/settings.service.js';
import {
  appliedCoupon,
  computeTotals,
  type CouponOutcome,
  evaluateCoupon,
  type PricedLines,
  priceLines,
  type PricingSettings,
  type Totals,
} from './pricing.js';

/** Who is buying, for the per-customer coupon rules (null = anonymous quote). */
export interface PricingCustomer {
  phone: string | null;
  userId: string | null;
  /** Any earlier order that was not cancelled (first-order-only coupons). */
  hasPreviousOrder: () => Promise<boolean>;
}

export interface PricingResult {
  quote: CartQuote;
  priced: PricedLines;
  coupon: CouponOutcome | null;
  totals: Totals;
  variants: Map<string, PricingVariant>;
  settings: PricingSettings;
}

/** Loads catalog prices, settings and the coupon, then runs the pure pricing rules. */
@Injectable()
export class PricingService {
  constructor(
    private readonly products: ProductsService,
    private readonly coupons: CouponsService,
    private readonly settingsService: SettingsService,
    @InjectClock() private readonly clock: Clock,
  ) {}

  async settings(): Promise<PricingSettings> {
    const [shipping, orders] = await Promise.all([
      this.settingsService.get('shipping'),
      this.settingsService.get('orders'),
    ]);
    return {
      maxQuantityPerItem: orders.maxQuantityPerItem,
      freeShippingThreshold: shipping.freeShippingThreshold,
      zoneFees: {
        inside_dhaka: shipping.zones.inside_dhaka.fee,
        outside_dhaka: shipping.zones.outside_dhaka.fee,
      },
    };
  }

  async price(
    input: {
      items: readonly CartLine[];
      couponCode?: string | undefined;
      zone?: ShippingZone | null;
    },
    customer: PricingCustomer | null,
  ): Promise<PricingResult> {
    const [settings, variants] = await Promise.all([
      this.settings(),
      this.products.variantsForPricing(input.items.map((l) => l.variantId)),
    ]);
    const priced = priceLines(input.items, variants, settings.maxQuantityPerItem);

    let coupon: CouponOutcome | null = null;
    const code = input.couponCode?.trim();
    if (code) {
      const record = await this.coupons.findByCode(code);
      const needsFacts =
        record && customer && (record.perCustomerLimit !== null || record.firstOrderOnly);
      const facts = needsFacts
        ? {
            usedByCustomer: await this.coupons.usedByCustomer(record.id, customer),
            hasPreviousOrder: record.firstOrderOnly ? await customer.hasPreviousOrder() : false,
          }
        : null;
      coupon = evaluateCoupon(record, priced.subtotal, this.clock.now(), facts);
    }
    const ok = coupon?.ok ? coupon : null;
    const totals = computeTotals(priced, ok, input.zone ?? null, settings);
    const quote: CartQuote = {
      items: priced.items,
      unavailableVariantIds: priced.unavailableVariantIds,
      itemCount: totals.itemCount,
      subtotal: totals.subtotal,
      discount: totals.itemDiscount,
      shippingFee:
        totals.shippingFee === null ? null : totals.shippingFee - totals.shippingDiscount,
      total: totals.total,
      coupon: ok ? appliedCoupon(ok, totals) : null,
      couponError: coupon && !coupon.ok ? coupon.error : null,
      freeShippingRemaining: totals.freeShippingRemaining,
    };
    return { quote, priced, coupon, totals, variants, settings };
  }
}

@Module({
  imports: [CatalogModule, CouponsModule, SettingsModule],
  providers: [PricingService],
  exports: [PricingService],
})
export class PricingModule {}
