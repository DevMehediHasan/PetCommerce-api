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
pnpm prisma:deploy            # apply migrations
pnpm seed:demo                # mock shop data + demo logins (runs seed:base too; dev only)
pnpm storage:init             # upload bucket in RustFS, public-read (idempotent; dev only)
pnpm dev                      # http://localhost:4000/api/v1
```

Local `.env` for the compose services:

```dotenv
# docker compose services (pick your own values; compose refuses to start without them)
POSTGRES_USER=<user>
POSTGRES_PASSWORD=<password>
POSTGRES_DB=petshop
STORAGE_ACCESS_KEY=<access-key>
STORAGE_SECRET_KEY=<secret-key>

# the API — DATABASE_URL user/password = POSTGRES_USER / POSTGRES_PASSWORD
DATABASE_URL=postgresql://<user>:<password>@127.0.0.1:5433/petshop
REDIS_URL=redis://127.0.0.1:6379/0
FRONTEND_ORIGIN=http://localhost:3000
COOKIE_SECURE=true
HASH_PEPPER=<random, ≥ 32 chars>

# e2e tests (required; database name must end in _test)
DATABASE_URL_TEST=postgresql://<user>:<password>@127.0.0.1:5433/petshop_test
REDIS_URL_TEST=redis://127.0.0.1:6379/15
```

The `DATABASE_URL` password is the `POSTGRES_PASSWORD` from the same file. Postgres stores the
credentials when the volume is first created: changing them later needs `docker compose down -v`
(wipes the dev database; re-run migrations and seeds).

## Database

- Schema: `prisma/schema.prisma`; migrations in `prisma/migrations` (CHECK constraints, the order
  number sequence and the audit-log trigger are hand-written migration SQL). A migration that
  has been committed is never edited: changes go into a new migration.
- `test/db/schema-drift.e2e-spec.ts` fails when the migrated database and the schema differ.
- Seeds:
  - `pnpm seed:base` — locations, admin roles/permissions, default settings. Production-safe,
    idempotent, never overwrites changed settings.
  - `pnpm seed:demo` — the frontend's mock shop (catalog, reviews, coupons, content, demo orders
    PS-250101..105) plus demo logins. Refuses `NODE_ENV=production` and non-local database hosts
    (`--force` overrides the host check only). Idempotent.
- Demo logins (development only): customer `demo@petshop.test` / `demo12345` (phone
  `01712345678`); admins `admin@`, `manager@`, `orders@`, `editor@petshop.test` / `DemoAdmin#2026`.
- Browse the data: `pnpm prisma:studio` (http://localhost:5555), or any Postgres client at
  `127.0.0.1:5433` with `POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DB` from `.env`.

## Scripts

| Script                | What it does                                                       |
| --------------------- | ------------------------------------------------------------------ |
| `pnpm dev`            | Compile in watch mode and restart the API on change                |
| `pnpm build`          | Production build to `dist/`                                        |
| `pnpm start`          | Run the build (`node dist/main.js`)                                |
| `pnpm lint`           | ESLint (type-aware)                                                |
| `pnpm typecheck`      | `tsc --noEmit`                                                     |
| `pnpm test`           | Unit tests (`src/**/*.spec.ts`, `prisma/**/*.spec.ts`)             |
| `pnpm test:e2e`       | E2E tests (`test/**/*.e2e-spec.ts`, need Postgres, Redis, storage) |
| `pnpm prisma:migrate` | Create/apply a migration in development                            |
| `pnpm prisma:deploy`  | Apply migrations (production, CI)                                  |
| `pnpm prisma:studio`  | Browse the database                                                |
| `pnpm seed:base`      | Reference data (production-safe)                                   |
| `pnpm seed:demo`      | Mock shop + demo logins (development only)                         |
| `pnpm storage:init`   | Create the dev upload bucket (development only)                    |
| `pnpm admin …`        | Admin CLI: create the first admin, reset 2FA, unlock (see below)   |

### Admin accounts

Admins log in with email + password and a mandatory authenticator app (TOTP); the first login
sets it up and shows 10 one-time recovery codes. `ADMIN_TOTP_ENCRYPTION_KEY` (32 random bytes,
base64) must be set or the API does not start.

```sh
pnpm admin create --email owner@shop.example --name "Shop Owner"   # hidden password prompt
pnpm admin create --email ops@shop.example --name "Ops" --role manager --generate  # temp password
pnpm admin reset-2fa --email owner@shop.example   # lost authenticator: enroll again at next login
pnpm admin unlock --email owner@shop.example      # clear a login lock
```

In production (no dev dependencies) run the built file: `node --env-file=.env dist/cli/admin-cli.js
create …`. Demo admins (`pnpm seed:demo`) never exist in production.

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
    health/             GET /health, GET /health/ready (outside /api/v1, internal only)
  modules/              business modules (added phase by phase)
  generated/prisma/     generated Prisma client (gitignored)
prisma/                 schema + migrations
test/                   e2e tests
```

## API conventions

- Prefix `/api/v1`. Swagger UI at `/api/v1/docs` in development when `SWAGGER_ENABLED=true`.
- Exception: health checks live at `/health` (liveness) and `/health/ready` (database + Redis),
  outside the prefix, so the public proxy (which forwards only `/api/v1`) never exposes them.
- Money: integer poisha. IDs: UUID (v7 for new rows). Times: UTC, ISO strings.
- Validation errors: `422 VALIDATION_FAILED` with `details.fieldErrors` keyed by dotted path.
- Errors never leak internals in production (5xx → `INTERNAL_ERROR` with a generic message).

## Storefront revalidation

Catalog writes put the affected Next.js cache tags into `revalidation_outbox` in the same
transaction; a BullMQ job (and a sweep every 10 s) POSTs them to `REVALIDATE_URL` with
`x-revalidate-secret: REVALIDATE_SECRET`, 64 tags per request. 5xx/timeouts are retried with
backoff (forever); 400/401/404 mean a configuration error: the rows are kept as dead and
`/health/ready` shows them (`revalidation.dead`). Without `REVALIDATE_URL` (development)
revalidation is off: a startup warning, saves still succeed. Manual refresh:
`POST /api/v1/admin/revalidate` (`cache.revalidate`). Queue state and the latest failures:
`GET /api/v1/admin/revalidate`. After fixing the URL/secret, send the dead rows again:
`POST /api/v1/admin/revalidate/dead/requeue`. While the frontend is down, rows wait (backoff up
to 5 min, no attempt limit); the first successful POST pulls the waiting rows forward.
Stock-driven changes (a product goes in or out of stock through an order, cancel, expiry,
revive or stock adjustment) write a row in that transaction; the 10 s sweep sends it.

## Security baseline

- helmet headers, CORS limited to `FRONTEND_ORIGIN` (with credentials), JSON body limit 100 kB.
- `trust proxy` from `TRUST_PROXY`; behind Cloudflare the client IP comes from
  `CF-Connecting-IP` (`TRUST_CLOUDFLARE=true`), but only when the direct peer is a trusted proxy.
  A forged header on a direct request is ignored.
- CSRF for cookie auth: every POST/PUT/PATCH/DELETE must come from `FRONTEND_ORIGIN`
  (Origin, else Referer) and send header `X-CSRF-Token` equal to the `ps_csrf` cookie. The cookie
  is issued on any response when missing, or explicitly by `GET /api/v1/csrf`.
  Server-to-server endpoints opt out with `@SkipCsrf()`.
- Rate limits in Redis: global per-IP limit on every route, stricter `@RateLimit()` policies on
  sensitive routes. The global limit fails open if Redis is down (logged); OTP/login limits will fail closed
  (added with those routes in B3).
- Logs redact cookies, tokens, passwords, phone, email, address and IPs.

## Deployment notes

- Caddy forwards only `/api/v1/*` to the API (same origin as the Next.js site). Health checks
  (Docker/orchestrator) call the app port directly: `http://127.0.0.1:4000/health/ready`.
- The API port must not be reachable from the internet: only Caddy (and healthchecks) talk to it.
- Behind Cloudflare (`TRUST_CLOUDFLARE=true`, `TRUST_PROXY=loopback` with Caddy on the same host):
  Caddy must trust `CF-Connecting-IP` from Cloudflare's IP ranges only and overwrite it for every
  other peer, otherwise a client that reaches Caddy directly could choose its own IP:

  ```caddyfile
  {
    servers {
      # Cloudflare ranges: https://www.cloudflare.com/ips/ (or the caddy-cloudflare-ip module)
      trusted_proxies static 173.245.48.0/20 103.21.244.0/22 ... 2400:cb00::/32 ...
      client_ip_headers CF-Connecting-IP
    }
  }
  shop.example.com {
    handle /api/v1/* {
      reverse_proxy 127.0.0.1:4000 {
        # {client_ip} is CF-Connecting-IP only when the peer is a trusted (Cloudflare) proxy.
        header_up CF-Connecting-IP {client_ip}
      }
    }
    handle { reverse_proxy 127.0.0.1:3000 }
  }
  ```

  Better still, firewall ports 80/443 to Cloudflare's ranges.
