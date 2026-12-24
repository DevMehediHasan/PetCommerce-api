import { describe, expect, it } from 'vitest';

import { auditDiff, scrubAudit } from './audit.service.js';

describe('audit log content', () => {
  it('drops secrets at any depth, whatever the caller passes', () => {
    const scrubbed = scrubAudit({
      email: 'a@b.test',
      passwordHash: '$argon2id$…',
      nested: { token: 't', TotpSecretEnc: 'x', list: [{ code: '123456', keep: 1 }] },
      recoveryCodes: ['A', 'B'],
    });
    expect(scrubbed).toEqual({ email: 'a@b.test', nested: { list: [{ keep: 1 }] } });
  });

  it('keeps only the fields that changed', () => {
    expect(
      auditDiff(
        { name: 'A', role: 'editor', isActive: true },
        { name: 'A', role: 'manager', isActive: true },
      ),
    ).toEqual({ before: { role: 'editor' }, after: { role: 'manager' } });
    expect(auditDiff(null, { reason: 'password' })).toEqual({
      before: null,
      after: { reason: 'password' },
    });
  });
});
