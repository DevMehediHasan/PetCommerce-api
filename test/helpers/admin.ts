import type { NestExpressApplication } from '@nestjs/platform-express';

import type { PrismaClient } from '../../src/generated/prisma/client.js';
import type { AdminRoleCode } from '../../src/modules/admin/permissions.js';
import { encryptTotpSecret, newTotpSecret, totpCode } from '../../src/modules/admin/totp.js';
import { hashPassword } from '../../src/modules/customers/passwords.js';
import { type Browser, browser } from './customer.js';
import { TEST_TOTP_KEY } from './test-env.js';

const KEY = Buffer.from(TEST_TOTP_KEY, 'base64');
export const ADMIN_PASSWORD = 'Correct-Horse-Battery-42';

let counter = 0;

/**
 * An enrolled admin straight in the DB, logged in (password + TOTP) in a new browser.
 * `stepClock` moves the app clock one TOTP step (30 s) and returns the new time.
 */
export async function loggedInAdmin(
  app: NestExpressApplication,
  prisma: PrismaClient,
  role: AdminRoleCode,
  stepClock: () => Date,
): Promise<{ b: Browser; id: string }> {
  const role_ = await prisma.role.findUniqueOrThrow({ where: { code: role } });
  const secret = newTotpSecret();
  const row = await prisma.adminUser.create({
    data: {
      email: `catalog-admin${++counter}-${role}-${Date.now()}@shop.test`,
      name: `Catalog Admin ${counter}`,
      roleId: role_.id,
      passwordHash: await hashPassword(ADMIN_PASSWORD),
    },
  });
  await prisma.adminUser.update({
    where: { id: row.id },
    data: { totpSecretEnc: encryptTotpSecret(secret, KEY, row.id), totpEnabledAt: new Date() },
  });
  const b = await browser(app);
  await b
    .post('/admin/auth/login', {
      email: row.email,
      password: ADMIN_PASSWORD,
      captchaToken: 'test',
    })
    .expect(200);
  await b.post('/admin/auth/totp/verify', { code: totpCode(secret, stepClock()) }).expect(200);
  return { b, id: row.id };
}
