import { describe, expect, it } from 'vitest';

import { bdPhoneSchema, emailSchema, normalizeBdPhone } from './validation.js';

describe('BD phone (frontend utils/phone.ts)', () => {
  it('normalizes the common prefixes', () => {
    for (const input of [
      '01712345678',
      '+8801712345678',
      '8801712345678',
      '008801712345678',
      '1712345678',
      '017-1234 5678',
    ]) {
      expect(normalizeBdPhone(input)).toBe('01712345678');
    }
  });

  it('accepts only 01[3-9]XXXXXXXX', () => {
    expect(bdPhoneSchema.safeParse('01212345678').success).toBe(false);
    expect(bdPhoneSchema.safeParse('0171234567').success).toBe(false);
    expect(bdPhoneSchema.parse(' +880 1912-345678 ')).toBe('01912345678');
  });

  it('lowercases emails', () => {
    expect(emailSchema.parse('A@B.Test')).toBe('a@b.test');
  });
});
