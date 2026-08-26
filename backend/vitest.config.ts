import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    env: {
      DATA_DIR: './test/.tmp-data',
      AUTH_TOKEN: '',
    },
    testTimeout: 10_000,
    // Only ever run our own test/*.test.ts files. `data/` holds arbitrary live
    // project code (including whatever test files Claude writes inside a
    // project's code/ during the Implementation stage) and must never be
    // scanned as part of this app's own test suite.
    include: ['test/**/*.test.ts'],
  },
});
