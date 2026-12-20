// Stand-ins for the frontend helpers the mock catalog imports (src/lib/utils/money.ts,
// src/lib/api/errors.ts) — same behaviour.
export { discountPercent } from '../../../src/modules/catalog/product-mappers.js';

export class ReferenceNotFound extends Error {
  readonly status = 404;
  readonly code = 'NOT_FOUND';
}

export const notFound = (what: string) => new ReferenceNotFound(`${what} not found`);
