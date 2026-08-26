import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    env: {
      DATA_DIR: './test/.tmp-data',
      AUTH_TOKEN: '',
    },
    testTimeout: 10_000,
  },
});
