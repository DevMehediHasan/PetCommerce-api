import {
  CreateBucketCommand,
  HeadBucketCommand,
  PutBucketPolicyCommand,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';

export interface S3Settings {
  STORAGE_ENDPOINT: string;
  STORAGE_REGION: string;
  STORAGE_ACCESS_KEY: string;
  STORAGE_SECRET_KEY: string;
  STORAGE_FORCE_PATH_STYLE: boolean;
}

/** S3 client for RustFS (dev) or Cloudflare R2 (production). */
export function createS3Client(settings: S3Settings): S3Client {
  return new S3Client({
    endpoint: settings.STORAGE_ENDPOINT,
    region: settings.STORAGE_REGION,
    forcePathStyle: settings.STORAGE_FORCE_PATH_STYLE,
    credentials: {
      accessKeyId: settings.STORAGE_ACCESS_KEY,
      secretAccessKey: settings.STORAGE_SECRET_KEY,
    },
    // R2 and RustFS do not support every flexible-checksum mode the SDK sends by default.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    maxAttempts: 3,
  });
}

/** true = exists, false = 404. Other failures (credentials, network) throw. */
export async function bucketExists(client: S3Client, bucket: string): Promise<boolean> {
  try {
    await client.send(new HeadBucketCommand({ Bucket: bucket }));
    return true;
  } catch (error) {
    if (error instanceof S3ServiceException && error.$metadata.httpStatusCode === 404) return false;
    throw error;
  }
}

/**
 * Creates the bucket if missing and (development) lets anyone read its objects, so the browser
 * can load uploaded images from STORAGE_PUBLIC_URL. Idempotent. Never used in production: the R2
 * bucket and its public domain are set up in the Cloudflare dashboard.
 */
export async function ensurePublicReadBucket(
  client: S3Client,
  bucket: string,
): Promise<'created' | 'exists'> {
  const existed = await bucketExists(client, bucket);
  if (!existed) await client.send(new CreateBucketCommand({ Bucket: bucket }));
  await client.send(
    new PutBucketPolicyCommand({
      Bucket: bucket,
      Policy: JSON.stringify({
        Version: '2012-10-17',
        Statement: [
          {
            Sid: 'PublicReadObjects',
            Effect: 'Allow',
            Principal: { AWS: ['*'] },
            Action: ['s3:GetObject'],
            Resource: [`arn:aws:s3:::${bucket}/*`],
          },
        ],
      }),
    }),
  );
  return existed ? 'exists' : 'created';
}
