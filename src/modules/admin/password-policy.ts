import { randomBytes } from 'node:crypto';

import { z } from 'zod';

export const ADMIN_PASSWORD_MIN = 12;
export const ADMIN_PASSWORD_MAX = 128;

/** A short list of passwords attackers try first (lower-cased, compared without separators). */
const COMMON = new Set([
  'password1234',
  'passwordpassword',
  'adminadminadmin',
  'administrator',
  'qwertyuiop12',
  '123456789012',
  '1234567890123',
  'iloveyou1234',
  'letmein12345',
  'welcome12345',
  'petshopadmin',
  'petshop123456',
  'changeme1234',
  'bangladesh123',
]);

export const adminPasswordSchema = z
  .string()
  .min(ADMIN_PASSWORD_MIN, { error: `Use at least ${ADMIN_PASSWORD_MIN} characters` })
  .max(ADMIN_PASSWORD_MAX, { error: `Use at most ${ADMIN_PASSWORD_MAX} characters` });

/** Why the password is not acceptable for this admin, or null. Length is checked by the schema. */
export function adminPasswordProblem(password: string, email: string): string | null {
  const compact = password.toLowerCase().replace(/[\s._-]/g, '');
  if (COMMON.has(compact)) return 'This password is too common. Choose another one.';
  if (new Set(compact).size < 5) return 'Use a less repetitive password.';
  const local = email.split('@')[0]!.toLowerCase();
  if (local.length >= 4 && compact.includes(local.replace(/[\s._-]/g, ''))) {
    return 'The password must not contain your email name.';
  }
  return null;
}

/** A temporary password for a new admin or a reset (shown once; must be changed at login). */
export const temporaryPassword = (): string => randomBytes(18).toString('base64url');
