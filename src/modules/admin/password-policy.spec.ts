import { describe, expect, it } from 'vitest';

import { adminPasswordProblem, adminPasswordSchema, temporaryPassword } from './password-policy.js';

describe('admin password policy', () => {
  it('needs 12–128 characters', () => {
    expect(adminPasswordSchema.safeParse('a'.repeat(11)).success).toBe(false);
    expect(adminPasswordSchema.safeParse('a'.repeat(129)).success).toBe(false);
    expect(adminPasswordSchema.safeParse('Tr0ub4dor&3xyz').success).toBe(true);
  });

  it('rejects common, repetitive and email-based passwords', () => {
    expect(adminPasswordProblem('Password-1234', 'a@b.test')).toMatch(/too common/);
    expect(adminPasswordProblem('aaaaaaaaaaaa', 'a@b.test')).toMatch(/repetitive/);
    expect(adminPasswordProblem('rahim.karim2026!', 'rahim.karim@shop.test')).toMatch(/email/);
    expect(adminPasswordProblem('correct horse battery', 'rahim@shop.test')).toBeNull();
  });

  it('temporary passwords pass the policy', () => {
    for (let i = 0; i < 50; i++) {
      const password = temporaryPassword();
      expect(adminPasswordSchema.safeParse(password).success).toBe(true);
      expect(adminPasswordProblem(password, 'someone@shop.test')).toBeNull();
    }
  });
});
