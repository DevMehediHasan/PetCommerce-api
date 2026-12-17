import { type DynamicModule, Module } from '@nestjs/common';

import { ConfigModule } from './core/config/config.module.js';
import type { Env } from './core/config/env.js';
import { HealthModule } from './core/health/health.module.js';
import { LoggerModule } from './core/logger/logger.module.js';
import { PrismaModule } from './core/prisma/prisma.module.js';
import { RedisModule } from './core/redis/redis.module.js';
import { SecurityModule } from './core/security/security.module.js';

@Module({})
export class AppModule {
  /** Built from the validated env so tests can boot the app with their own configuration. */
  static forRoot(env: Env): DynamicModule {
    return {
      module: AppModule,
      imports: [
        ConfigModule.forRoot(env),
        LoggerModule,
        PrismaModule,
        RedisModule,
        SecurityModule,
        HealthModule,
        // Feature modules (src/modules/*) are added phase by phase.
      ],
    };
  }
}
