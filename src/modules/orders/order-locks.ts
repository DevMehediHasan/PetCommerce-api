import { lockKey } from '../../core/prisma/locks.js';
import type { Prisma } from '../../generated/prisma/client.js';

/**
 * LOCK ORDER — every transaction that touches orders, stock or coupons takes its locks in this
 * order, so two transactions can never wait on each other in a cycle (no deadlocks):
 *
 *   0. the idempotency_keys row (FOR UPDATE)     — claim / replay (replay then locks 2)
 *   1. advisory locks (lockKeys: all keys of the transaction, sorted)
 *   2. the order row (SELECT … FOR UPDATE)        — cancel, expiry, payment settle
 *   3. product_variants rows, by variant id ASC  — stock deduct / return
 *   4. the coupons row                            — used_count claim / release
 *   5. products rows, by product id ASC          — recomputeProductAggregates(…, { only: 'stock' })
 *
 * Order create has no existing order row (it inserts one), so it goes 1 → 3 → 4 → 5, then
 * marks its own idempotency row completed. That row is in_progress (claimed in an earlier,
 * committed transaction) and nobody else locks it until its 60 s claim lock runs out, which is
 * longer than the order transaction's 20 s timeout, so this late update cannot form a cycle.
 * Admin stock edits (B5a) must follow 3 → 5 as well.
 */
export async function lockKeys(tx: Prisma.TransactionClient, keys: Iterable<string>) {
  for (const key of [...new Set(keys)].sort()) await lockKey(tx, key);
}

export const sortedUnique = (values: Iterable<string>) => [...new Set(values)].sort();
