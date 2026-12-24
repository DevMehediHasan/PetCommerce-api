import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

import { generateSecret, generateSync, generateURI, verifySync } from 'otplib';

/**
 * Admin TOTP (RFC 6238: SHA-1, 6 digits, 30 s). ±1 time step is accepted (clock drift); the
 * caller stores the accepted step so the same code (step) is never accepted twice.
 */
export const TOTP_RULES = { periodSeconds: 30, digits: 6, toleranceSeconds: 30 } as const;

const CODE_PATTERN = /^\d{6}$/;

export const newTotpSecret = (): string => generateSecret();

export const totpUri = (issuer: string, account: string, secret: string): string =>
  generateURI({ issuer, label: account, secret });

/** The time step the code belongs to, or null when it is wrong (or not after `afterStep`). */
export function verifyTotp(
  secret: string,
  code: string,
  now: Date,
  afterStep?: bigint | null,
): number | null {
  if (!CODE_PATTERN.test(code)) return null;
  const result = verifySync({
    secret,
    token: code,
    epoch: Math.floor(now.getTime() / 1000),
    epochTolerance: TOTP_RULES.toleranceSeconds,
    ...(afterStep !== null && afterStep !== undefined ? { afterTimeStep: Number(afterStep) } : {}),
  });
  return result.valid && 'timeStep' in result ? result.timeStep : null;
}

/** The code for a moment (tests, the CLI's self-check). */
export const totpCode = (secret: string, at: Date): string =>
  generateSync({ secret, epoch: Math.floor(at.getTime() / 1000) });

/*
 * Secret at rest: AES-256-GCM. Blob = version(1) | key id(4) | iv(12) | tag(16) | ciphertext.
 * The key id (first 4 bytes of sha256(key)) picks the key on decrypt, so a rotation can keep the
 * previous key for old rows. The admin's id is the additional authenticated data: a blob copied
 * to another admin's row does not decrypt.
 */
const BLOB_VERSION = 1;
const keyId = (key: Buffer) => createHash('sha256').update(key).digest().subarray(0, 4);

export function encryptTotpSecret(
  secret: string,
  key: Buffer,
  adminId: string,
): Uint8Array<ArrayBuffer> {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(adminId));
  const encrypted = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
  // A copy in a plain ArrayBuffer (what Prisma's Bytes fields take).
  return new Uint8Array(
    Buffer.concat([Buffer.from([BLOB_VERSION]), keyId(key), iv, cipher.getAuthTag(), encrypted]),
  );
}

/** Throws when no configured key matches or the blob was tampered with. */
export function decryptTotpSecret(blob: Uint8Array, keys: Buffer[], adminId: string): string {
  const data = Buffer.from(blob);
  if (data.length < 34 || data[0] !== BLOB_VERSION) throw new Error('unknown TOTP secret format');
  const id = data.subarray(1, 5);
  const key = keys.find((candidate) => keyId(candidate).equals(id));
  if (!key) throw new Error('TOTP secret was encrypted with a key that is not configured');
  const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(5, 17));
  decipher.setAAD(Buffer.from(adminId));
  decipher.setAuthTag(data.subarray(17, 33));
  return Buffer.concat([decipher.update(data.subarray(33)), decipher.final()]).toString('utf8');
}
