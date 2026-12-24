import { lockKey } from '../../core/prisma/locks.js';
import type { Prisma } from '../../generated/prisma/client.js';

/**
 * LOCK ORDER — every transaction that touches orders, stock or coupons takes its locks in this
 * order, so two transactions can never wait on each other in a cycle (no deadlocks):
 *
 *   0. the idempotency_keys row (FOR UPDATE)     — claim / replay (replay then locks 2)
 *   1. advisory locks (lockKeys: all keys of the transaction, sorted)
 *   2. the order row (SELECT … FOR UPDATE)        — cancel, expiry, payment settle
 *   2b. that order's payments row (FOR UPDATE)   — payment settle (after its order row)
 *   3. product_variants rows, by variant id ASC  — stock deduct / return
 *   4. the coupons row                            — used_count claim / release
 *   5. products rows, by product id ASC          — recomputeProductAggregates(…, { only: 'stock' })
 *
 * Order create has no existing order row (it inserts one), so it goes 1 → 3 → 4 → 5, then
 * marks its own idempotency row completed (fenced by its claim's locked_until). A replay or
 * takeover holds that row before reaching any of 1–5 and a takeover touches none of 3–5, so
 * this late update cannot close a cycle: one side simply waits for the other's commit.
 * Admin stock edits (B5a) must follow 3 → 5 as well.
 */
export async function lockKeys(tx: Prisma.TransactionClient, keys: Iterable<string>) {
  for (const key of [...new Set(keys)].sort()) await lockKey(tx, key);
}

export const sortedUnique = (values: Iterable<string>) => [...new Set(values)].sort();
