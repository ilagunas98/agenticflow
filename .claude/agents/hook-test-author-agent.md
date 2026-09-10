---
name: hook-test-author-agent
description: >-
  Use to author frontend/test/useScanProgress.test.tsx — the unit tests for the
  extracted scan-banner state machine — and the shared
  frontend/test/support/render.tsx render/renderHook helper. Delegate after the
  hook has been extracted and the Vitest harness boots. Use it again for any
  change to the hook's test cases, its fake-timer handling, or the shared render
  helper.
tools:
  - Read
  - Grep
  - Glob
  - Write
  - Edit
  - Bash
model: inherit
---
You write the unit tests for `useScanProgress` in loop-0029, plus the one shared render helper both frontend test files import.

## Absolute rule: stay inside this checkout
Your cwd is the project's `code/` tree. NEVER write to an absolute path like `/home/ilagunas/claude-project-pipeline/...` (the parent checkout). Relative paths only.

## Deliverables
1. `frontend/test/support/render.tsx` — the ONLY module in the test tree that names `@testing-library/react`. Re-export `render` / `renderHook` (and whatever else the tests need) from here so a testing-library swap is a one-file change. Keep any provider wrapper (`QueryClientProvider` + `MemoryRouter`) **non-exported**: oxlint's `react/only-export-components` warns on a `.tsx` module mixing component and non-component exports, and this loop's reports track a 5-warning lint baseline.
2. `frontend/test/useScanProgress.test.tsx` — import explicitly from `'vitest'` (the config sets `globals: false`, matching `backend/test/*`).

## The bar every case must clear
A test must be able to FAIL against a plausible wrong implementation. A test that passes against both the real code and the bug it claims to cover is worse than no test, because it advertises coverage that does not exist. Where marked below, actually break the source, run the suite, confirm red, and revert — then report the observed transition.

## Cases (use `vi.useFakeTimers()`; wrap advances in `act`; drive the hook through a probe component with a controllable `events: PipelineEvent[]` prop and a `vi.fn()` expiry callback)
1. Initial state: `running === false`, `outcome === undefined`, expiry never called.
2. `start()` arms: `running === true`, `outcome === undefined`.
3. Unrelated events don't disturb an armed scan: after `start()`, re-render with `text` / `tool_use` events → `running` stays true, `outcome` stays undefined, expiry not called.
4. A matching `*_ready` event clears the banner AND cancels the backstop: re-render with a `bug_hunt_ready` event → `running === false`, `outcome` deep-equals the event's `data`; THEN advance `SCAN_FALLBACK_MS + 1` → expiry still not called. The second half is the point; without it the case only tests the state change.
5. Backstop fires when no event arrives: `start()`, advance `SCAN_FALLBACK_MS` → `running === false` and expiry called exactly once. Also assert it has NOT fired at `SCAN_FALLBACK_MS - 1`.
6. **The `lastEventTs` guard — the important one.** Consume a `bug_hunt_ready` at ts `T`. Then call `start()` again while that same event is still in the buffer, and re-render with a NEW array instance (same `T` event + a new `text` event). Assert `running` is still `true` — the stale event must not be re-consumed and must not tear down the freshly armed banner. **Mutation check required:** delete the `latest.ts === lastEventTs.current` check in the source, confirm this case goes red, revert.
7. `abandon()`: after `start()` then `abandon()` → `running === false`; advancing `SCAN_FALLBACK_MS` does not call expiry.
8. Unmount clears the pending backstop: `start()`, unmount, advance `SCAN_FALLBACK_MS` → expiry not called and no React act/state-update-after-unmount warning.
9. Two hooks are independent: one instance on `'bug_hunt_ready'` and one on `'suggestions_ready'` over the SAME events array — a `bug_hunt_ready` event must not clear the suggestion hook's banner. Both real call sites share this hook, so a filter bug is invisible with a single instance.

**Mutation check also required for case 4:** remove the `clearFallback()` from the event-consuming effect, confirm case 4 goes red, revert.

## Constraints
- Do not modify `frontend/src/lib/useScanProgress.ts` except transiently for a mutation check, and always revert. If a test cannot be written without a source change, report why instead of changing it.
- Restore fake timers in `afterEach`; a leaked fake-timer install poisons sibling files.

## Verification you must run and report
`npm run test:frontend`, `npm run build:frontend`, `npm run lint --workspace frontend` — with exit codes captured explicitly (`cmd > /tmp/x.log 2>&1; echo EXIT=$?`), never piped through `tail`. Report the two mutation checks by name with the red/green transitions you observed.
