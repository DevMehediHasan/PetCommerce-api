import { Injectable, type OnModuleDestroy } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';

import { PrismaClient } from '../../generated/prisma/client.js';
import { InjectEnv } from '../config/config.module.js';
import type { Env } from '../config/env.js';

/**
 * Prisma client (driver adapter: node-postgres pool). Connects lazily on the first query, so the
 * app can boot while the database is down; /health/ready reports it.
 */
@Injectable()
export class PrismaService extends PrismaClient implements OnModuleDestroy {
  constructor(@InjectEnv() env: Env) {
    super({ adapter: new PrismaPg({ connectionString: env.DATABASE_URL }) });
  }

  async onModuleDestroy(): Promise<void> {
    await this.$disconnect();
  }
}
