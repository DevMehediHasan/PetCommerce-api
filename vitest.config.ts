import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

// SWC compiles the tests so Nest's decorator metadata (DI) works (esbuild doesn't emit it).
export default defineConfig({
  plugins: [swc.vite({ module: { type: 'es6' } })],
  test: {
    include: ['src/**/*.spec.ts', 'prisma/**/*.spec.ts'],
    environment: 'node',
    restoreMocks: true,
  },
});
