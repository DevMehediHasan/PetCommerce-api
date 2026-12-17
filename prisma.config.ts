import { existsSync } from 'node:fs';

import { defineConfig } from 'prisma/config';

// Prisma CLI does not read .env by itself (Prisma 7). The app validates env with zod at startup.
if (existsSync('.env')) process.loadEnvFile('.env');

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
  },
  datasource: {
    // Optional here so `prisma generate` works without a database (CI, postinstall).
    url: process.env.DATABASE_URL ?? '',
  },
});
