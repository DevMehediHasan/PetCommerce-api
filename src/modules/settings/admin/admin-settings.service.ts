import { Injectable } from '@nestjs/common';
import { z } from 'zod';

import { iso } from '../../../contract/mappers.js';
import { AppException } from '../../../core/errors/app-exception.js';
import { ErrorCode } from '../../../core/errors/error-codes.js';
import { validationException } from '../../../core/errors/validation.js';
import { PrismaService } from '../../../core/prisma/prisma.service.js';
import { type Clock, InjectClock } from '../../../core/time/clock.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import type { AdminPrincipal } from '../../admin/admin-session.service.js';
import { type AuditActor, AuditService } from '../../audit-log/audit.service.js';
import { SETTINGS_KEYS, type SettingsKey, settingsSchemas } from '../settings.schema.js';

export const saveSettingSchema = z.strictObject({
  version: z.number().int().positive(),
  value: z.unknown(),
});

export interface AdminSettingView {
  key: SettingsKey;
  value: unknown;
  version: number;
  updatedAt: string;
  updatedBy: { id: string; name: string } | null;
}

const isKey = (key: string): key is SettingsKey => (SETTINGS_KEYS as string[]).includes(key);

/**
 * Staff settings (B5b-2). Saved with the SAME strict schema the runtime parses with, under the
 * row lock and the version the form loaded; audit row in the same transaction. There is no
 * server-side settings cache: every request (checkout, quote, public settings) reads the row,
 * so a save applies to the very next request on every API instance. Only GET /settings/public
 * carries a 60 s HTTP cache (PublicCache).
 */
@Injectable()
export class AdminSettingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @InjectClock() private readonly clock: Clock,
  ) {}

  async list(): Promise<AdminSettingView[]> {
    const rows = await this.prisma.setting.findMany({
      where: { key: { in: SETTINGS_KEYS } },
      include: { updatedBy: { select: { id: true, name: true } } },
      orderBy: { key: 'asc' },
    });
    return rows.map(toView);
  }

  async save(
    admin: AdminPrincipal,
    actor: AuditActor,
    key: string,
    input: z.output<typeof saveSettingSchema>,
  ): Promise<AdminSettingView> {
    if (!isKey(key)) {
      throw validationException([{ message: `Unknown settings key "${key}"`, path: ['key'] }]);
    }
    const parsed = settingsSchemas[key].safeParse(input.value);
    if (!parsed.success) {
      throw validationException(
        parsed.error.issues.map((issue) => ({ ...issue, path: ['value', ...issue.path] })),
      );
    }
    await this.prisma.$transaction(async (tx) => {
      const [row] = await tx.$queryRaw<Array<{ version: number; value: Prisma.JsonValue }>>`
        SELECT version, value FROM settings WHERE key = ${key} FOR UPDATE`;
      if (!row) throw new AppException(404, ErrorCode.NOT_FOUND, 'Settings row missing.');
      if (row.version !== input.version) {
        throw new AppException(
          409,
          ErrorCode.VERSION_CONFLICT,
          'These settings changed since you loaded them. Reload and try again.',
          { currentVersion: row.version },
        );
      }
      await tx.setting.update({
        where: { key },
        data: {
          value: parsed.data,
          updatedById: admin.adminId,
          updatedAt: this.clock.now(),
        },
      });
      await this.audit.record(tx, actor, {
        action: 'settings.updated',
        // The key in entityType: the before/after diff keeps changed fields only.
        entityType: `settings:${key}`,
        entityId: null,
        before: { value: row.value },
        after: { value: parsed.data },
      });
    });
    const saved = await this.prisma.setting.findUniqueOrThrow({
      where: { key },
      include: { updatedBy: { select: { id: true, name: true } } },
    });
    return toView(saved);
  }
}

function toView(
  row: Prisma.SettingGetPayload<{ include: { updatedBy: { select: { id: true; name: true } } } }>,
): AdminSettingView {
  return {
    key: row.key as SettingsKey,
    value: row.value,
    version: row.version,
    updatedAt: iso(row.updatedAt),
    updatedBy: row.updatedBy,
  };
}
