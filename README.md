# PetCommerce API

NestJS backend for the PetShop BD storefront (Next.js frontend, separate repository). The API
follows the frontend's contract 1:1: request/response DTOs mirror the frontend's `src/types`,
lists are `Paginated<T> = { items, page, pageSize, total }` and every error is
`{ code, message, details? }`.

## Stack

- Node 24, pnpm, TypeScript 6 (strict), ESM
- NestJS 12 (Express 5), zod v4 validation (`StandardSchemaValidationPipe`)
- PostgreSQL 18 + Prisma 7 (migrations only, never manual schema changes)
- Redis (session cache, rate limits, OTP state, BullMQ)
- S3-compatible storage (dev: RustFS in Docker, production: Cloudflare R2)
- pino structured logs (PII and secrets redacted)
- Vitest + supertest

## Getting started

```bash
cp .env.example .env          # fill in the values (see comments in the file)
docker compose up -d          # postgres (host port 5433), redis, storage
pnpm install                  # also generates the Prisma client
pnpm prisma:migrate           # apply migrations (from phase B1)
pnpm dev                      # http://localhost:4000/api/v1
```

Local `.env` for the compose services:

```dotenv
DATABASE_URL=postgresql://petshop:petshop@localhost:5433/petshop
REDIS_URL=redis://localhost:6379/0
FRONTEND_ORIGIN=http://localhost:3000
COOKIE_SECURE=true
DATABASE_URL_TEST=postgresql://petshop:petshop@localhost:5433/petshop_test
REDIS_URL_TEST=redis://localhost:6379/15
```

## Scripts

| Script                | What it does                                               |
| --------------------- | ---------------------------------------------------------- |
| `pnpm dev`            | Compile in watch mode and restart the API on change        |
| `pnpm build`          | Production build to `dist/`                                |
| `pnpm start`          | Run the build (`node dist/main.js`)                        |
| `pnpm lint`           | ESLint (type-aware)                                        |
| `pnpm typecheck`      | `tsc --noEmit`                                             |
| `pnpm test`           | Unit tests (`src/**/*.spec.ts`)                            |
| `pnpm test:e2e`       | E2E tests (`test/**/*.e2e-spec.ts`, need Postgres + Redis) |
| `pnpm prisma:migrate` | Create/apply a migration in development                    |
| `pnpm prisma:deploy`  | Apply migrations in production                             |

## Layout

```
src/
  main.ts               entry: validates env (fail fast), starts the app
  bootstrap.ts          app setup shared with e2e tests (helmet, CORS, cookies, limits, prefix…)
  app.module.ts
  core/                 infrastructure
    config/             zod env schema + ConfigModule (inject with @InjectEnv())
    errors/             AppException, error codes, global filter, validation errors
    logger/             pino (nestjs-pino) + redaction list
    http/               cookie names, client IP
    prisma/             PrismaService (driver adapter)
    redis/              shared ioredis client
    rate-limit/         Redis rate limiter + @RateLimit()
    security/           CSRF (Origin + double-submit) guard, GET /csrf
    health/             GET /health, GET /health/ready
  modules/              business modules (added phase by phase)
  generated/prisma/     generated Prisma client (gitignored)
prisma/                 schema + migrations
test/                   e2e tests
```

## API conventions

- Prefix `/api/v1`. Swagger UI at `/api/v1/docs` in development when `SWAGGER_ENABLED=true`.
- Money: integer poisha. IDs: UUID (v7 for new rows). Times: UTC, ISO strings.
- Validation errors: `422 VALIDATION_FAILED` with `details.fieldErrors` keyed by dotted path.
- Errors never leak internals in production (5xx → `INTERNAL_ERROR` with a generic message).

## Security baseline

- helmet headers, CORS limited to `FRONTEND_ORIGIN` (with credentials), JSON body limit 100 kB.
- `trust proxy` from `TRUST_PROXY`; behind Cloudflare the client IP comes from
  `CF-Connecting-IP` (`TRUST_CLOUDFLARE=true`).
- CSRF for cookie auth: every POST/PUT/PATCH/DELETE must come from `FRONTEND_ORIGIN`
  (Origin, else Referer) and send header `X-CSRF-Token` equal to the `ps_csrf` cookie. The cookie
  is issued on any response when missing, or explicitly by `GET /api/v1/csrf`.
  Server-to-server endpoints opt out with `@SkipCsrf()`.
- Rate limits in Redis: global per-IP limit on every route, stricter `@RateLimit()` policies on
  sensitive routes. The global limit fails open if Redis is down; OTP/login limits fail closed.
- Logs redact cookies, tokens, passwords, phone, email, address and IPs.
