import { type DynamicModule, StandardSchemaValidationPipe, type Type } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { Logger } from 'nestjs-pino';

import { AppModule, type AppOptions } from './app.module.js';
import type { Env } from './core/config/env.js';
import { AllExceptionsFilter } from './core/errors/exception.filter.js';
import { validationException } from './core/errors/validation.js';
import { csrfCookieMiddleware, CSRF_HEADER } from './core/security/csrf.js';

import { API_PREFIX } from './core/http/api-prefix.js';

export { API_PREFIX };
/** Routes served without API_PREFIX (internal only; see setGlobalPrefix below). */
export const HEALTH_PATHS = ['health', 'health/ready'] as const;

/**
 * Creates and configures the app (shared by main.ts and the e2e tests): security headers,
 * cookies, body limits, CORS, prefix, validation, error format, Swagger (development only).
 */
export async function createApp(
  env: Env,
  options: { extraModules?: Array<Type | DynamicModule> } & AppOptions = {},
): Promise<NestExpressApplication> {
  const root = AppModule.forRoot(env, { clock: options.clock });
  // Tests may add modules (e.g. probe controllers); production never passes any.
  root.imports = [...(root.imports ?? []), ...(options.extraModules ?? [])];
  const app = await NestFactory.create<NestExpressApplication>(root, {
    bufferLogs: true,
    bodyParser: false,
  });
  app.useLogger(app.get(Logger));

  app.set('trust proxy', env.TRUST_PROXY);
  app.disable('x-powered-by');
  app.use(
    helmet({
      // JSON API: nothing should render or frame it. Swagger UI (development) needs scripts.
      contentSecurityPolicy:
        env.NODE_ENV === 'development'
          ? false
          : { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } },
      crossOriginResourcePolicy: { policy: 'same-site' },
      hsts: env.NODE_ENV === 'production',
    }),
  );
  app.use(cookieParser());
  app.useBodyParser('json', { limit: '100kb' });
  app.useBodyParser('urlencoded', { limit: '20kb', extended: false });
  app.enableCors({
    origin: env.FRONTEND_ORIGIN,
    credentials: true,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'],
    allowedHeaders: ['Content-Type', 'Accept', CSRF_HEADER, 'Idempotency-Key', 'X-Request-Id'],
    exposedHeaders: ['X-Request-Id', 'Retry-After'],
    maxAge: 600,
  });
  app.use(csrfCookieMiddleware(env.COOKIE_SECURE));

  // Health stays outside /api/v1: the reverse proxy forwards only /api/v1, so /health and
  // /health/ready are reachable on the app port only (Docker/orchestrator healthchecks).
  app.setGlobalPrefix(API_PREFIX, { exclude: [...HEALTH_PATHS] });
  app.useGlobalPipes(
    new StandardSchemaValidationPipe({
      // Handlers get the parsed value (coerced numbers, defaults, transforms), not the raw input.
      transform: true,
      exceptionFactory: validationException,
    }),
  );
  app.useGlobalFilters(new AllExceptionsFilter(env.NODE_ENV !== 'production'));
  app.enableShutdownHooks();

  if (env.NODE_ENV === 'development' && env.SWAGGER_ENABLED) {
    const config = new DocumentBuilder()
      .setTitle('PetShop BD API')
      .setVersion('1')
      .addCookieAuth('ps_session')
      .build();
    SwaggerModule.setup(`${API_PREFIX}/docs`, app, () => SwaggerModule.createDocument(app, config));
  }

  return app;
}
