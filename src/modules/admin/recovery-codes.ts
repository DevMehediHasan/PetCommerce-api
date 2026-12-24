import { randomBytes } from 'node:crypto';

import { pepperedHash } from '../../core/security/hashing.js';

/** Crockford base32 (no I, L, O, U): 32 symbols = 5 bits each. */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const SYMBOLS = 16; // 16 × 5 = 80 bits of entropy per code

export const RECOVERY_CODE_COUNT = 10;

/** A new code, e.g. "7KQ2-M9XD-4TRB-0WZ8" (80 random bits). */
export function newRecoveryCode(): string {
  const bytes = randomBytes(SYMBOLS);
  let code = '';
  // 256 is a multiple of 32: the low 5 bits of a random byte are uniform.
  for (const byte of bytes) code += ALPHABET[byte & 31];
  return code.match(/.{4}/g)!.join('-');
}

/** Upper-cased, separators removed, Crockford look-alikes mapped; null when not a code. */
export function normalizeRecoveryCode(input: string): string | null {
  const value = input.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  return value.length === SYMBOLS && [...value].every((c) => ALPHABET.includes(c)) ? value : null;
}

/** Stored form: HMAC-SHA256 with the server pepper (codes are random, a slow hash is not needed). */
export const hashRecoveryCode = (pepper: string, normalized: string) =>
  pepperedHash(pepper, `admin-recovery-code:${normalized}`);
