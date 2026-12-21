/**
 * pnpm storage:init — creates the dev upload bucket (STORAGE_BUCKET) in the docker compose RustFS
 * and makes its objects publicly readable. Idempotent: safe to run again.
 *
 * Development only: refuses NODE_ENV=production (the production R2 bucket and its public domain
 * are set up in the Cloudflare dashboard, and the API's R2 token has no bucket-admin rights).
 */
import { existsSync } from 'node:fs';

import { z } from 'zod';

import { storageEnvShape } from '../src/core/config/env.js';
import { createS3Client, ensurePublicReadBucket } from '../src/core/storage/s3.js';

async function main(): Promise<void> {
  if (existsSync('.env')) process.loadEnvFile('.env');
  if (process.env.NODE_ENV === 'production') {
    throw new Error('development only (NODE_ENV=production)');
  }
  const parsed = z.object(storageEnvShape).safeParse(process.env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    throw new Error(`invalid storage settings in .env:\n  ${problems.join('\n  ')}`);
  }
  const env = parsed.data;
  const client = createS3Client(env);
  try {
    const result = await ensurePublicReadBucket(client, env.STORAGE_BUCKET);
    process.stdout.write(
      `storage:init: bucket "${env.STORAGE_BUCKET}" ${result === 'created' ? 'created' : 'already exists'}; ` +
        `objects are public at ${env.STORAGE_PUBLIC_URL}/<key>\n`,
    );
  } finally {
    client.destroy();
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`storage:init: FAILED — ${(error as Error).message}\n`);
  process.exitCode = 1;
});
