import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    // The WAF reads `cf`/Request and the optimizer reads WebCrypto. Both exist
    // on Node 18+, but Request/Response/Headers come from undici there while
    // workerd ships its own — pin the node-fetch implementation so the test
    // runtime matches the WAF's dual-runtime code paths (see readBounded).
    environment: 'node',
    setupFiles: ['./test/setup.ts'],
    include: ['test/**/*.test.ts'],
    testTimeout: 15000,
  },
});
