import { existsSync } from 'node:fs';

import { PrismaPg } from '@prisma/adapter-pg';

import { PrismaClient } from '../../../src/generated/prisma/client.js';

/** DATABASE_URL from the environment, or from .env (development). */
export function databaseUrl(): string {
  if (!process.env.DATABASE_URL && existsSync('.env')) process.loadEnvFile('.env');
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set.');
  return url;
}

export function createSeedClient(url: string): PrismaClient {
  return new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
}

/** Runs a seed entry point: prints the summary, sets a non-zero exit code on failure. */
export async function runSeed(name: string, main: () => Promise<Record<string, number>>) {
  try {
    const counts = await main();
    process.stdout.write(`${name}: done\n`);
    for (const [key, value] of Object.entries(counts)) {
      process.stdout.write(`  ${key.padEnd(22)} ${value}\n`);
    }
  } catch (error) {
    process.stderr.write(`${name}: FAILED — ${(error as Error).message}\n`);
    process.exitCode = 1;
  }
}
