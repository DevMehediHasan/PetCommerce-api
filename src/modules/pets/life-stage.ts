/** Whole months from `birthDate` to `today` (both yyyy-mm-dd), never negative. Frontend's ageInMonths. */
export function ageInMonths(birthDate: string, today: string): number {
  const [year, month, day] = birthDate.split('-').map(Number);
  const [nowYear, nowMonth, nowDay] = today.split('-').map(Number);
  if (!year || !month || !day || !nowYear || !nowMonth || !nowDay) return 0;
  let months = (nowYear - year) * 12 + (nowMonth - month);
  if (nowDay < day) months -= 1;
  return Math.max(0, months);
}

export type LifeStageValue = 'baby' | 'adult' | 'senior';

/**
 * Life stage from age (an option value of the "lifeStage" attribute): under 1 year → baby,
 * 7 years and older → senior, otherwise adult. Same rule as the mock; one place to vary it per
 * pet type later.
 */
export function lifeStageValue(birthDate: string | null, today: string): LifeStageValue | null {
  if (!birthDate) return null;
  const months = ageInMonths(birthDate, today);
  return months < 12 ? 'baby' : months >= 84 ? 'senior' : 'adult';
}
