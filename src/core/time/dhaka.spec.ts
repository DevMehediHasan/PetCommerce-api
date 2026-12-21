import { describe, expect, it } from 'vitest';

import { dhakaDate } from './dhaka.js';

describe('dhakaDate (SMS daily cap resets at midnight in Bangladesh)', () => {
  it('switches day at 18:00 UTC', () => {
    expect(dhakaDate(new Date('2026-12-21T17:59:59.999Z'))).toBe('2026-12-21');
    expect(dhakaDate(new Date('2026-12-21T18:00:00.000Z'))).toBe('2026-12-22');
  });
});
