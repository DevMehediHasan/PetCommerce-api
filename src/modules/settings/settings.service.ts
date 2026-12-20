import { Injectable, Logger } from '@nestjs/common';

import { PrismaService } from '../../core/prisma/prisma.service.js';
import {
  type Settings,
  type SettingsKey,
  settingsSchemas,
  toPublicSettings,
  type PublicSettings,
} from './settings.schema.js';

/** Reads the runtime settings rows. Other modules use this service, never the table. */
@Injectable()
export class SettingsService {
  private readonly logger = new Logger(SettingsService.name);

  constructor(private readonly prisma: PrismaService) {}

  async get<K extends SettingsKey>(key: K): Promise<Settings[K]> {
    const row = await this.prisma.setting.findUnique({ where: { key } });
    return this.parse(key, row?.value);
  }

  async getAll(): Promise<Settings> {
    const rows = await this.prisma.setting.findMany({
      where: { key: { in: Object.keys(settingsSchemas) } },
    });
    const values = new Map(rows.map((row) => [row.key, row.value]));
    const keys = Object.keys(settingsSchemas) as SettingsKey[];
    return Object.fromEntries(
      keys.map((key) => [key, this.parse(key, values.get(key))]),
    ) as Settings;
  }

  async getPublic(): Promise<PublicSettings> {
    return toPublicSettings(await this.getAll());
  }

  private parse<K extends SettingsKey>(key: K, value: unknown): Settings[K] {
    const parsed = settingsSchemas[key].safeParse(value);
    if (parsed.success) return parsed.data as Settings[K];
    // Missing seed:base or a bad admin write: a server problem, not the client's.
    this.logger.error({ key, issues: parsed.error.issues }, 'Invalid or missing settings row');
    // The exception filter turns it into a generic 500 INTERNAL_ERROR.
    throw new Error(`Invalid or missing settings row "${key}"`);
  }
}
