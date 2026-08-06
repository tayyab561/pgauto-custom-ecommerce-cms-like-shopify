import { defineConfig } from 'vitest/config';
import swc from 'unplugin-swc';

export default defineConfig({
  test: {
    globalSetup: ['./test/global-setup.ts'],
    testTimeout: 30_000,
    hookTimeout: 60_000,
    // Tests share one database and one Redis namespace; run files serially.
    fileParallelism: false,
  },
  // NestJS resolves dependencies from emitDecoratorMetadata, which esbuild
  // (vitest's default transform) does not emit. SWC does.
  plugins: [swc.vite({ module: { type: 'es6' } })],
});
