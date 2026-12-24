import { describe, expect, it } from 'vitest';

import { hashRecoveryCode, newRecoveryCode, normalizeRecoveryCode } from './recovery-codes.js';

describe('recovery codes', () => {
  it('are 16 Crockford base32 symbols (80 bits), grouped by 4, and unique', () => {
    const codes = Array.from({ length: 2000 }, newRecoveryCode);
    for (const code of codes)
      expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/);
    expect(new Set(codes).size).toBe(codes.length);
    expect(Math.log2(32) * 16).toBe(80);
  });

  it('normalize: case, spaces, dashes and look-alike letters; garbage is null', () => {
    const code = newRecoveryCode();
    const compact = code.replace(/-/g, '');
    expect(normalizeRecoveryCode(code.toLowerCase())).toBe(compact);
    expect(normalizeRecoveryCode(` ${code.replace(/-/g, ' ')} `)).toBe(compact);
    expect(normalizeRecoveryCode('OOOO-IIII-LLLL-0000')).toBe('0000111111110000');
    expect(normalizeRecoveryCode('short')).toBeNull();
    expect(normalizeRecoveryCode('UUUU-UUUU-UUUU-UUUU')).toBeNull();
  });

  it('are stored as a peppered hash, never in clear', () => {
    const normalized = normalizeRecoveryCode(newRecoveryCode())!;
    const hash = hashRecoveryCode('p'.repeat(32), normalized);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toContain(normalized.toLowerCase());
    expect(hashRecoveryCode('q'.repeat(32), normalized)).not.toBe(hash);
  });
});
