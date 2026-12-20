// REFERENCE COPY of the content/location handlers in the frontend's mock client
// (E:\PERSONAL\Ecom, src/lib/api/mock/client.ts), used only by the contract tests.
import { areas, banners, districts, divisions, flashSale, products } from './mocks.js';
import * as catalog from './catalog.js';
import type { BannerPlacement } from '../../../src/contract/types/index.js';

export const listBanners = (placement: BannerPlacement) =>
  banners
    .filter((b) => b.isActive && b.placement === placement)
    .sort((a, b) => a.position - b.position);

export const getActiveFlashSale = () => ({
  ...flashSale,
  products: products
    .filter((p) => p.status === 'active' && flashSale.productIds.includes(p.id))
    .map(catalog.toListItem),
});

export const listDivisions = () => divisions;
export const listDistricts = (divisionId: string) =>
  districts.filter((d) => d.divisionId === divisionId);
export const listAreas = (districtId: string) =>
  areas.filter((a) => a.districtId === districtId).sort((a, b) => a.name.localeCompare(b.name));
