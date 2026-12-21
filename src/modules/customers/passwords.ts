import { hash, verify } from '@node-rs/argon2';

/** argon2id with the library defaults (memory-hard; ~tens of ms per hash). */
export const hashPassword = (password: string) => hash(password);

let dummyHash: Promise<string> | undefined;

/**
 * Verifies a password. Without a stored hash (unknown email, no password set) it still runs one
 * argon2 verification against a dummy hash, so response time does not reveal whether an account
 * exists.
 */
export async function verifyPassword(stored: string | null, password: string): Promise<boolean> {
  if (!stored) {
    dummyHash ??= hash('dummy-password-for-constant-time');
    await verify(await dummyHash, password).catch(() => false);
    return false;
  }
  return verify(stored, password).catch(() => false);
}
