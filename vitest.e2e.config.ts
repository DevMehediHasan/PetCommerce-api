import { existsSync } from 'node:fs';

import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

// DATABASE_URL_TEST / REDIS_URL_TEST come from .env (see test/helpers/test-env.ts).
if (existsSync('.env')) process.loadEnvFile('.env');

export default defineConfig({
  plugins: [swc.vite({ module: { type: 'es6' } })],
  test: {
    include: ['test/**/*.e2e-spec.ts'],
    environment: 'node',
    // Migrates the test database (name must end in "_test") before any suite runs.
    globalSetup: ['test/setup/migrate-test-db.ts'],
    // E2E suites share one test database: run files one after another.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
