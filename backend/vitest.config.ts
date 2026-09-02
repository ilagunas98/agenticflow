import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    env: {
      DATA_DIR: './test/.tmp-data',
      AUTH_TOKEN: '',
      // Cut the suite off from the developer's real mirror checkout.
      // `config.ts` loads backend/.env in tests too, and several integration
      // tests reach the *configured* mirror rather than a fixture — so with
      // MIRROR_REPO_PATH pointing at this repo, a run on a clean tree called
      // `syncMirror` on it for real. That is not read-only in either
      // direction: behind, it fast-forwards HEAD (hot-reloading the running
      // `tsx watch` server onto new code, with none of applyUpdate's
      // verification); ahead, `pushCurrent` publishes local HEAD to
      // `MIRROR_BRANCH` on the remote. On 2026-08-31 a run did exactly that,
      // pushing two unreviewed local commits straight to master.
      //
      // Empty disables it at the three places that read it (mirrorSync,
      // updateService, strayWriteGuard), all of which guard on falsiness.
      // dotenv never overrides an already-set variable, so this wins over
      // backend/.env; a test that needs a mirror still sets its own path
      // before a dynamic import (see updateRoutes.integration.test.ts).
      MIRROR_REPO_PATH: '',
      // Auto-push retry/backoff (orchestrator/remoteSync.ts's triggerRemotePush,
      // computeBackoffDelayMs). Production defaults (1000ms base / 30000ms cap)
      // would make any test that exercises a retryable-failure path take tens
      // of seconds per attempt sequence; these tiny overrides keep every such
      // path — anywhere in the suite, not just remotePushRetry's own tests —
      // done in milliseconds without each test having to inject its own delay.
      REMOTE_PUSH_RETRY_BASE_DELAY_MS: '5',
      REMOTE_PUSH_RETRY_MAX_DELAY_MS: '20',
    },
    testTimeout: 10_000,
    // Only ever run our own test/*.test.ts files. `data/` holds arbitrary live
    // project code (including whatever test files Claude writes inside a
    // project's code/ during the Implementation stage) and must never be
    // scanned as part of this app's own test suite.
    include: ['test/**/*.test.ts'],
  },
});
