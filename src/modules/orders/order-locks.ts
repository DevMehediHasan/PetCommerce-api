import { lockKey } from '../../core/prisma/locks.js';
import type { Prisma } from '../../generated/prisma/client.js';

/**
 * LOCK ORDER — every transaction that touches orders, stock or coupons takes its locks in this
 * order, so two transactions can never wait on each other in a cycle (no deadlocks):
 *
 *   0. the idempotency_keys row (FOR UPDATE)     — claim / replay (replay then locks 2)
 *   1. advisory locks (lockKeys: all keys of the transaction, sorted) — hoarding guards, coupon
 *      per-customer / first-order checks (order create, and order revive in payment settle:
 *      taken BEFORE the order row)
 *   2. the order row (SELECT … FOR NO KEY UPDATE) — cancel, expiry, payment settle, retry
 *   3. that order's payments rows (FOR NO KEY UPDATE / UPDATE) — settle, release, retry
 *   4. product_variants rows, by variant id ASC  — stock deduct / return / revive
 *   5. the coupons row                            — used_count claim / release
 *   6. products rows, by product id ASC          — recomputeProductAggregates(…, { only: 'stock' })
 *
 * Order create has no existing order row (it inserts one), so it goes 1 → 4 → 5 → 6 (its new
 * payment row is an insert, which nobody else can be waiting on), then
 * marks its own idempotency row completed (fenced by its claim's locked_until). A replay or
 * takeover holds that row before reaching any of 1–6 and a takeover touches none of 4–6, so
 * this late update cannot close a cycle: one side simply waits for the other's commit.
 * Admin catalog writes (B5a-3) follow 4 → 6 as well: stock adjustments lock their variant row
 * (the conditional UPDATE), then the product (stock columns); product status changes, variant
 * create / edit / delete lock ALL the product's variants (id ASC, lockVariants) before the
 * product row (version bump). Order create re-checks the product is live after its variant lock,
 * so an archive / unpublish either commits first (→ CART_CHANGED) or waits for the order.
 * Product edits that touch no variants lock only the product row (6). Staff order actions
 * (B5b-1a: status, cancel, delivery failed, return) take 2 → 3 (the paid session, for a refund
 * row) → 4 (restock) → 5 (coupon release) → 6 (sold_count, stock columns). Refund processing
 * (B5b-1b) must follow 2 → 3.
 *
 * Rows 2–3 are locked FOR NO KEY UPDATE, never FOR UPDATE: inserts that reference them
 * (payment_events written outside these transactions, status events, movements) take FOR KEY
 * SHARE through their foreign keys, payments first, then orders. FOR UPDATE conflicts with that
 * and closed a cycle (settle holding the order and waiting for a payment row that an event
 * insert held while it waited for the order). Primary keys never change, so NO KEY UPDATE still
 * excludes every other locker.
 */
export async function lockKeys(tx: Prisma.TransactionClient, keys: Iterable<string>) {
  for (const key of [...new Set(keys)].sort()) await lockKey(tx, key);
}

/** Advisory keys guarding a coupon's per-customer and first-order rules (create and revive). */
export function couponLockKeys(
  coupon: { id: string; firstOrderOnly: boolean },
  phone: string,
  userId: string | null,
): string[] {
  const keys = [`coupon:${coupon.id}:phone:${phone}`];
  if (userId) keys.push(`coupon:${coupon.id}:user:${userId}`);
  if (coupon.firstOrderOnly) {
    keys.push(`first-order:phone:${phone}`);
    if (userId) keys.push(`first-order:user:${userId}`);
  }
  return keys;
}

export const sortedUnique = (values: Iterable<string>) => [...new Set(values)].sort();
