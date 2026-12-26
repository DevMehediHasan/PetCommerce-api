import { type DynamicModule, Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';

import { ConfigModule } from './core/config/config.module.js';
import type { Env } from './core/config/env.js';
import { HealthModule } from './core/health/health.module.js';
import { LoggerModule } from './core/logger/logger.module.js';
import { PrismaModule } from './core/prisma/prisma.module.js';
import { RedisModule } from './core/redis/redis.module.js';
import { CaptchaModule } from './core/captcha/captcha.service.js';
import { PublicCacheInterceptor } from './core/http/public-cache.js';
import { SecurityModule } from './core/security/security.module.js';
import { StorageModule } from './core/storage/storage.service.js';
import { QueueModule } from './core/queue/queue.service.js';
import { type Clock, ClockModule } from './core/time/clock.js';
import { AddressesModule } from './modules/addresses/addresses.module.js';
import { AdminModule } from './modules/admin/admin.module.js';
import { AuthModule } from './modules/auth/auth.module.js';
import { CartModule } from './modules/cart/cart.module.js';
import { CatalogModule } from './modules/catalog/catalog.module.js';
import { ContentModule } from './modules/content/content.module.js';
import { CustomersModule } from './modules/customers/customers.module.js';
import { DashboardModule } from './modules/dashboard/dashboard.module.js';
import { LocationsModule } from './modules/locations/locations.module.js';
import { MediaModule } from './modules/media/media.module.js';
import { OrdersModule } from './modules/orders/orders.module.js';
import { OtpModule } from './modules/otp/otp.module.js';
import { PaymentsModule } from './modules/payments/payments.module.js';
import { PetsModule } from './modules/pets/pets.module.js';
import { ReviewsModule } from './modules/reviews/reviews.module.js';
import { RevalidationModule } from './modules/revalidation/revalidation.module.js';
import { SettingsModule } from './modules/settings/settings.module.js';
import { SupportModule } from './modules/support/support.module.js';

export interface AppOptions {
  /** Tests pin "now" (e.g. to the frontend mock's anchor date). */
  clock?: Clock;
}

@Module({})
export class AppModule {
  /** Built from the validated env so tests can boot the app with their own configuration. */
  static forRoot(env: Env, options: AppOptions = {}): DynamicModule {
    return {
      module: AppModule,
      providers: [{ provide: APP_INTERCEPTOR, useClass: PublicCacheInterceptor }],
      imports: [
        ConfigModule.forRoot(env),
        ClockModule.forRoot(options.clock),
        LoggerModule,
        PrismaModule,
        RedisModule,
        SecurityModule,
        CaptchaModule,
        StorageModule,
        QueueModule,
        HealthModule,
        RevalidationModule,
        SettingsModule,
        LocationsModule,
        CatalogModule,
        ReviewsModule,
        ContentModule,
        OtpModule,
        AuthModule,
        CustomersModule,
        SupportModule,
        AddressesModule,
        MediaModule,
        PetsModule,
        CartModule,
        OrdersModule,
        PaymentsModule.forRoot(env),
        AdminModule,
        DashboardModule,
      ],
    };
  }
}
