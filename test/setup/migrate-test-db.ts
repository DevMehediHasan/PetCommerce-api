import { DeleteObjectCommand, ListObjectsV2Command, type S3Client } from '@aws-sdk/client-s3';

import { createS3Client, ensurePublicReadBucket } from '../../src/core/storage/s3.js';
import { prismaCli } from '../helpers/db.js';
import { testEnv } from '../helpers/test-env.js';

/** Removes every object left in the test bucket by an earlier run. */
async function emptyBucket(client: S3Client, bucket: string): Promise<void> {
  let token: string | undefined;
  do {
    const page = await client.send(
      new ListObjectsV2Command({ Bucket: bucket, ContinuationToken: token }),
    );
    await Promise.all(
      (page.Contents ?? []).map((object) =>
        client.send(new DeleteObjectCommand({ Bucket: bucket, Key: object.Key })),
      ),
    );
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
}

/**
 * Vitest globalSetup (e2e): bring the test database up to the latest migration, and create (or
 * empty) the test upload bucket, once per run.
 */
export default async function setup(): Promise<void> {
  prismaCli('migrate deploy');
  const env = testEnv();
  const client = createS3Client(env);
  try {
    await ensurePublicReadBucket(client, env.STORAGE_BUCKET);
    await emptyBucket(client, env.STORAGE_BUCKET);
  } finally {
    client.destroy();
  }
}
