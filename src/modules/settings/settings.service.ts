import { Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';

import { ReadinessChecks } from '../../core/health/readiness-checks.js';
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
export class SettingsService implements OnApplicationBootstrap {
  private readonly logger = new Logger(SettingsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly readiness: ReadinessChecks,
  ) {}

  /**
   * A bad or missing row makes every request that needs it fail with 500, so look at all of them
   * at startup: log each problem and keep reporting it on /health/ready (checked live, so a fix
   * through PUT /admin/settings/:key clears it). The app still starts.
   */
  async onApplicationBootstrap(): Promise<void> {
    this.readiness.register('settings', () => this.problems());
    const problems = await this.problems().catch((error: unknown) => [
      `settings could not be read: ${(error as Error).message}`,
    ]);
    for (const problem of problems) {
      this.logger.error(`Settings problem: ${problem}. Fix it with PUT /admin/settings/:key.`);
    }
  }

  /** "key: path message" per invalid field, "key: missing" per missing row. */
  async problems(): Promise<string[]> {
    const keys = Object.keys(settingsSchemas) as SettingsKey[];
    const rows = await this.prisma.setting.findMany({ where: { key: { in: keys } } });
    const values = new Map(rows.map((row) => [row.key, row.value]));
    const problems: string[] = [];
    for (const key of keys) {
      if (!values.has(key)) {
        problems.push(`${key}: missing (run seed:base)`);
        continue;
      }
      const parsed = settingsSchemas[key].safeParse(values.get(key));
      if (parsed.success) continue;
      for (const issue of parsed.error.issues.slice(0, 5)) {
        problems.push(`${key}: ${issue.path.join('.') || '(value)'} ${issue.message}`);
      }
    }
    return problems;
  }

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
