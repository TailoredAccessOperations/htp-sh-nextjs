import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    setupFiles: ['./tests/setup.ts'],
    hookTimeout: 60000, // integration suite cold-starts `wrangler dev`
    testTimeout: 30000,
  },
});
