import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Deliberately NOT importing @vitejs/plugin-react: its peer is Vite 8 while
  // the Vitest that runs this resolves Vite 7 from the repo root. Fast Refresh
  // is meaningless under test; the automatic JSX runtime below is all we need.
  esbuild: { jsx: 'automatic' },
  test: {
    environment: 'jsdom',
    // Explicit imports from 'vitest', matching backend/test/*. Keeps oxlint
    // from seeing undeclared globals in these files.
    globals: false,
    // Scoped exactly like backend/vitest.config.ts's `include`, and for the
    // same reason: never scan anything but our own test files.
    //
    // FAILURE MODE TO KNOW: if `test/` ever ends up with no matching file,
    // `vitest run` exits 1 with "No test files found" — and because
    // UPDATE_VERIFY_COMMANDS runs this command, that blocks the app's own
    // self-update until a human looks. `passWithNoTests` is deliberately NOT
    // set: a verification step that passes because it tested nothing is worse
    // than one that fails loudly. (`frontend/tsconfig.test.json` has the
    // matching trap from the compiler's side — TS18003.) So: never empty
    // `frontend/test/`; delete the runner wiring with it if it ever goes.
    include: ['test/**/*.test.{ts,tsx}'],
  },
});
