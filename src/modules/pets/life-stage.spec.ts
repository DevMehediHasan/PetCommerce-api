import { describe, expect, it } from 'vitest';

import { ageInMonths, lifeStageValue } from './life-stage.js';

describe('ageInMonths', () => {
  it('counts whole months, a month completes on the same day of the month', () => {
    expect(ageInMonths('2025-12-21', '2026-12-21')).toBe(12);
    expect(ageInMonths('2025-12-22', '2026-12-21')).toBe(11);
    expect(ageInMonths('2026-12-21', '2026-12-21')).toBe(0);
    expect(ageInMonths('2027-01-01', '2026-12-21')).toBe(0);
  });
});

describe('lifeStageValue', () => {
  it('baby under 1 year, senior from 7 years, adult between; unknown without a birth date', () => {
    expect(lifeStageValue(null, '2026-12-21')).toBeNull();
    expect(lifeStageValue('2025-12-22', '2026-12-21')).toBe('baby');
    expect(lifeStageValue('2025-12-21', '2026-12-21')).toBe('adult');
    expect(lifeStageValue('2019-12-22', '2026-12-21')).toBe('adult');
    expect(lifeStageValue('2019-12-21', '2026-12-21')).toBe('senior');
  });
});
