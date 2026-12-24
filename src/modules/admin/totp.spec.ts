import { describe, expect, it } from 'vitest';

import {
  decryptTotpSecret,
  encryptTotpSecret,
  newTotpSecret,
  totpCode,
  totpUri,
  verifyTotp,
} from './totp.js';

const KEY = Buffer.alloc(32, 1);
const OLD_KEY = Buffer.alloc(32, 2);
const ADMIN = '01900000-0000-7000-8000-000000000001';
const NOW = new Date('2026-12-25T10:00:15.000Z');

describe('TOTP secret encryption', () => {
  it('round-trips, never stores the secret in clear, and binds the blob to the admin', () => {
    const secret = newTotpSecret();
    const blob = encryptTotpSecret(secret, KEY, ADMIN);
    expect(Buffer.from(blob).includes(Buffer.from(secret))).toBe(false);
    expect(decryptTotpSecret(blob, [KEY], ADMIN)).toBe(secret);
    expect(() => decryptTotpSecret(blob, [KEY], '01900000-0000-7000-8000-000000000002')).toThrow();
  });

  it('decrypts with the previous key during a rotation, fails with an unknown key', () => {
    const secret = newTotpSecret();
    const blob = encryptTotpSecret(secret, OLD_KEY, ADMIN);
    expect(decryptTotpSecret(blob, [KEY, OLD_KEY], ADMIN)).toBe(secret);
    expect(() => decryptTotpSecret(blob, [KEY], ADMIN)).toThrow(/not configured/);
  });

  it('rejects a tampered blob', () => {
    const blob = Buffer.from(encryptTotpSecret(newTotpSecret(), KEY, ADMIN));
    blob[blob.length - 1]! ^= 1;
    expect(() => decryptTotpSecret(blob, [KEY], ADMIN)).toThrow();
  });
});

describe('TOTP codes', () => {
  const secret = newTotpSecret();

  it('accepts the current code and ±1 time step, nothing further', () => {
    expect(verifyTotp(secret, totpCode(secret, NOW), NOW)).toBe(Math.floor(NOW.getTime() / 30000));
    expect(
      verifyTotp(secret, totpCode(secret, new Date(NOW.getTime() - 30000)), NOW),
    ).not.toBeNull();
    expect(
      verifyTotp(secret, totpCode(secret, new Date(NOW.getTime() + 30000)), NOW),
    ).not.toBeNull();
    expect(verifyTotp(secret, totpCode(secret, new Date(NOW.getTime() - 90000)), NOW)).toBeNull();
  });

  it('never accepts a step at or before the last used one (replay)', () => {
    const code = totpCode(secret, NOW);
    const step = verifyTotp(secret, code, NOW)!;
    expect(verifyTotp(secret, code, NOW, BigInt(step))).toBeNull();
    expect(verifyTotp(secret, code, NOW, BigInt(step - 1))).toBe(step);
  });

  it('rejects malformed codes', () => {
    for (const bad of ['', '12345', '1234567', 'abcdef', ' 123456']) {
      expect(verifyTotp(secret, bad, NOW)).toBeNull();
    }
  });

  it('builds an otpauth URI for authenticator apps', () => {
    expect(totpUri('PetShop Admin', 'a@b.test', 'JBSWY3DPEHPK3PXP')).toBe(
      'otpauth://totp/PetShop%20Admin:a%40b.test?secret=JBSWY3DPEHPK3PXP&issuer=PetShop%20Admin',
    );
  });
});
