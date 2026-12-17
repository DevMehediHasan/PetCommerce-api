import { type DynamicModule, Global, Inject, Module } from '@nestjs/common';

import type { Env } from './env.js';

export const ENV = Symbol('ENV');

/** Injects the validated environment: `constructor(@InjectEnv() private readonly env: Env)`. */
export const InjectEnv = () => Inject(ENV);

@Global()
@Module({})
export class ConfigModule {
  /** `env` is validated by `loadEnv()` before the app is created (see main.ts). */
  static forRoot(env: Env): DynamicModule {
    return {
      module: ConfigModule,
      providers: [{ provide: ENV, useValue: Object.freeze({ ...env }) }],
      exports: [ENV],
    };
  }
}
