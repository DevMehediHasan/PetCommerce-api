import type { Prisma } from '../../generated/prisma/client.js';

/**
 * Transaction-scoped advisory lock on an arbitrary key (released at COMMIT/ROLLBACK). Serializes
 * read-check-write sequences per owner, e.g. "at most 10 addresses" or "exactly one default",
 * without locking rows of another module's table.
 */
export async function lockKey(tx: Prisma.TransactionClient, key: string): Promise<void> {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))::text`;
}
