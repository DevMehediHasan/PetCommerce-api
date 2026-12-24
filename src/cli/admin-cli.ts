/**
 * Admin CLI — the only way to create the FIRST admin (production too), and the recovery path
 * when no admin can log in.
 *
 *   pnpm admin create --email a@shop.test --name "Shop Owner" [--role admin] [--generate]
 *   pnpm admin reset-2fa --email a@shop.test
 *   pnpm admin unlock --email a@shop.test
 *
 * Production (built): node --env-file=.env dist/cli/admin-cli.js <same arguments>
 *
 * The password is typed into a hidden prompt (twice), or --generate prints a random temporary
 * one ONCE (must be changed at first login). Every admin sets up TOTP at first login. Each
 * command writes an audit row (actor_type = system).
 */
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { PrismaPg } from '@prisma/adapter-pg';

import { emailSchema, personNameSchema } from '../contract/validation.js';
import { PrismaClient } from '../generated/prisma/client.js';
import { scrubAudit } from '../modules/audit-log/audit.service.js';
import { hashPassword } from '../modules/customers/passwords.js';
import {
  adminPasswordProblem,
  adminPasswordSchema,
  temporaryPassword,
} from '../modules/admin/password-policy.js';
import type { AdminRoleCode } from '../modules/admin/permissions.js';

const ROLE_CODES: readonly AdminRoleCode[] = ['admin', 'manager', 'order_handler', 'editor'];

export class CliError extends Error {}

type Db = PrismaClient;

async function auditCli(
  db: Pick<Db, 'auditLog'>,
  action: string,
  entityId: string,
  after: Record<string, unknown>,
) {
  await db.auditLog.create({
    data: {
      adminUserId: null,
      actorType: 'system',
      action,
      entityType: 'admin_user',
      entityId,
      after: scrubAudit({ via: 'cli', ...after }) as object,
    },
  });
}

export async function createAdmin(
  db: Db,
  input: { email: string; name: string; role: string; password: string; temporary: boolean },
): Promise<{ id: string }> {
  const email = emailSchema.safeParse(input.email);
  if (!email.success) throw new CliError('Invalid --email.');
  const name = personNameSchema.safeParse(input.name);
  if (!name.success) throw new CliError('Invalid --name.');
  if (!ROLE_CODES.includes(input.role as AdminRoleCode)) {
    throw new CliError(`--role must be one of: ${ROLE_CODES.join(', ')}.`);
  }
  const length = adminPasswordSchema.safeParse(input.password);
  if (!length.success) throw new CliError(length.error.issues[0]!.message);
  const problem = adminPasswordProblem(input.password, email.data);
  if (problem) throw new CliError(problem);

  const passwordHash = await hashPassword(input.password);
  return db.$transaction(async (tx) => {
    if (await tx.adminUser.findUnique({ where: { email: email.data }, select: { id: true } })) {
      throw new CliError('An admin with this email already exists.');
    }
    const role = await tx.role.findUnique({ where: { code: input.role as AdminRoleCode } });
    if (!role) throw new CliError('Roles are missing: run pnpm seed:base first.');
    const admin = await tx.adminUser.create({
      data: {
        email: email.data,
        name: name.data,
        roleId: role.id,
        passwordHash,
        mustChangePassword: input.temporary,
        passwordChangedAt: new Date(),
      },
      select: { id: true },
    });
    await auditCli(tx, 'admin_user.created', admin.id, {
      email: email.data,
      name: name.data,
      role: input.role,
      mustChangePassword: input.temporary,
    });
    return admin;
  });
}

async function findAdmin(db: Pick<Db, 'adminUser'>, email: string) {
  const parsed = emailSchema.safeParse(email);
  const admin = parsed.success
    ? await db.adminUser.findUnique({ where: { email: parsed.data }, select: { id: true } })
    : null;
  if (!admin) throw new CliError('No admin with this email.');
  return admin;
}

/** Clears TOTP + recovery codes and signs the admin out everywhere: enroll at next login. */
export async function resetAdminTwoFactor(db: Db, email: string): Promise<void> {
  const admin = await findAdmin(db, email);
  await db.$transaction(async (tx) => {
    await tx.adminUser.update({
      where: { id: admin.id },
      data: {
        totpSecretEnc: null,
        totpPendingSecretEnc: null,
        totpEnabledAt: null,
        totpLastUsedStep: null,
      },
    });
    await tx.adminRecoveryCode.deleteMany({ where: { adminUserId: admin.id } });
    await tx.adminSession.updateMany({
      where: { adminUserId: admin.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    await auditCli(tx, 'admin_user.totp_reset', admin.id, {});
  });
}

export async function unlockAdmin(db: Db, email: string): Promise<void> {
  const admin = await findAdmin(db, email);
  await db.$transaction(async (tx) => {
    await tx.adminUser.update({
      where: { id: admin.id },
      data: { failedLoginCount: 0, lockedUntil: null },
    });
    await auditCli(tx, 'admin_user.unlocked', admin.id, {});
  });
}

/** Reads a line without echoing it (the password never appears on screen or in history). */
async function readHidden(prompt: string): Promise<string> {
  const { stdin, stdout } = process;
  if (!stdin.isTTY) {
    throw new CliError('No interactive terminal: run it in a terminal, or use --generate.');
  }
  stdout.write(prompt);
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding('utf8');
  return new Promise((resolve, reject) => {
    let value = '';
    const done = () => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      stdout.write('\n');
    };
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n') {
          done();
          resolve(value);
          return;
        }
        if (char === '\u0003') {
          done();
          reject(new CliError('Cancelled.'));
          return;
        }
        if (char === '\u007f' || char === '\b') value = value.slice(0, -1);
        else value += char;
      }
    };
    stdin.on('data', onData);
  });
}

async function main(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;
  const { values } = parseArgs({
    args: rest,
    options: {
      email: { type: 'string' },
      name: { type: 'string' },
      role: { type: 'string', default: 'admin' },
      generate: { type: 'boolean', default: false },
    },
    strict: true,
  });
  if (!values.email) throw new CliError('--email is required.');

  if (!process.env.DATABASE_URL && existsSync('.env')) process.loadEnvFile('.env');
  const url = process.env.DATABASE_URL;
  if (!url) throw new CliError('DATABASE_URL is not set.');
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
  try {
    switch (command) {
      case 'create': {
        if (!values.name) throw new CliError('--name is required.');
        let password: string;
        if (values.generate) {
          password = temporaryPassword();
        } else {
          password = await readHidden('Password (min 12 characters): ');
          if ((await readHidden('Repeat password: ')) !== password) {
            throw new CliError('The passwords do not match.');
          }
        }
        const admin = await createAdmin(db, {
          email: values.email,
          name: values.name,
          role: values.role,
          password,
          temporary: values.generate,
        });
        process.stdout.write(`Admin created (${admin.id}).\n`);
        if (values.generate) {
          process.stdout.write(
            `Temporary password (shown once, must be changed at first login): ${password}\n`,
          );
        }
        process.stdout.write('Two-factor authentication is set up at the first login.\n');
        return;
      }
      case 'reset-2fa':
        await resetAdminTwoFactor(db, values.email);
        process.stdout.write('2FA reset; all sessions revoked. Enroll again at the next login.\n');
        return;
      case 'unlock':
        await unlockAdmin(db, values.email);
        process.stdout.write('Unlocked.\n');
        return;
      default:
        throw new CliError(
          'Usage: admin <create|reset-2fa|unlock> --email … (see the file header)',
        );
    }
  } finally {
    await db.$disconnect();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    const message = error instanceof CliError ? error.message : (error as Error).stack;
    process.stderr.write(`admin: ${message}\n`);
    process.exitCode = 1;
  });
}
