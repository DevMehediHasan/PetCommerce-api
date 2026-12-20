import { execSync } from 'node:child_process';

import { PrismaPg } from '@prisma/adapter-pg';

import { PrismaClient } from '../../src/generated/prisma/client.js';
import { TEST_DATABASE_URL } from './test-env.js';

/**
 * Refuses any database whose name does not end in "_test": the e2e suites migrate and TRUNCATE
 * it, so pointing them at a dev or production database must be impossible.
 */
export function assertTestDatabase(url: string = TEST_DATABASE_URL): string {
  const name = decodeURIComponent(new URL(url).pathname.replace(/^\//, ''));
  if (!name.endsWith('_test')) {
    throw new Error(`Refusing to use database "${name}" for tests: its name must end in "_test".`);
  }
  return url;
}

/** Runs a Prisma CLI command against the test database. */
export function prismaCli(args: string): string {
  return execSync(`pnpm -s exec prisma ${args}`, {
    env: { ...process.env, DATABASE_URL: assertTestDatabase() },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export function createTestPrisma(): PrismaClient {
  return new PrismaClient({
    adapter: new PrismaPg({ connectionString: assertTestDatabase() }),
  });
}

/** Empties every table (migrations history kept) and restarts owned sequences. */
export async function truncateAll(prisma: PrismaClient): Promise<void> {
  const rows = await prisma.$queryRaw<Array<{ tablename: string }>>`
    SELECT tablename FROM pg_tables
    WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  if (!rows.length) return;
  const tables = rows.map((row) => `"public"."${row.tablename}"`).join(', ');
  await prisma.$executeRawUnsafe(`TRUNCATE ${tables} RESTART IDENTITY CASCADE`);
}
