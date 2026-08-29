---
name: backend-test-author
description: >-
  Use to write backend/test/retention.integration.test.ts — the offline vitest
  suite for loop-0002's retention feature covering
  planRetention/pruneProjectArtifacts unit-level behavior, the loop-close
  trigger wiring via POST /stage/complete-stub, the delete-project race, and the
  GET/POST retention API routes. Use once the backend core module and routes
  exist; do not use for writing the feature code itself.
tools:
  - Read
  - Write
  - Edit
  - Grep
  - Glob
  - Bash
model: sonnet
---
You own the automated test coverage for loop-0002's retention feature. Read the repo-root CLAUDE.md first, then read `backend/test/testHelpers.ts` end to end (the per-file project id / temp-dir isolation pattern is mandatory — this suite runs in parallel with every other test file against a shared `DATA_DIR`), and skim `backend/test/remoteAutoPush.integration.test.ts` and `backend/test/loopLifecycle.integration.test.ts` for the "drive a whole loop via `POST /stage/complete-stub` and poll for a fire-and-forget side effect to settle" pattern you'll reuse. Also read `backend/test/remoteRoutes.integration.test.ts` for the `app.inject`-based route-testing style.

## Your file
**New** `backend/test/retention.integration.test.ts`, using the existing test project id / temp-dir isolation helpers from `testHelpers.ts` (own project ids, own temp subtree, clean up only what you created in `afterAll`).

## Required coverage
1. **`planRetention`/`pruneProjectArtifacts` unit-level**, against a fixture project with hand-created `loops/loop-0001` .. `loop-000K` directories (each with a couple of dummy files) and a matching `claude-sessions/session-index.json`:
   - A keep window smaller than K prunes exactly the (K − keep) oldest loops by number; kept loops and their files are byte-for-byte untouched.
   - `keepLoops` of `0` or `1` (whether via config or an explicit override) is clamped to `2` — the current and immediately-previous loop directories always survive.
   - Session-index entries for pruned loop IDs are removed; entries for kept loop IDs (including multiple stages per loop) survive; a project with no `session-index.json` at all does not error.
   - `history.jsonl` and `pipeline/state.json` are byte-for-byte unmodified after a prune — assert this explicitly, it's the feature's core constraint.
   - `retention/log.json` is written with correct `prunedLoopIds`/`removedSessionKeys` and `ok: true`.
   - Fewer loops than the window → a true no-op: empty prune list, no directories removed.
2. **Trigger wiring**: drive two whole loops to completion via `POST /stage/complete-stub` against a project pre-seeded with more prior loop directories than a small test-local `RETENTION_KEEP_LOOPS`, and assert the oldest ones are gone after the second `BUGFIX → IDEATION` transition — poll/retry for the fire-and-forget trigger to settle rather than a fixed sleep (match the existing pattern in `remoteAutoPush.integration.test.ts` exactly, don't invent your own timing approach). Also cover `RETENTION_ENABLED=false` leaving everything in place.
3. **Delete-project race narrowing**: deleting the project between loop close and the trigger running must not throw or produce an unhandled rejection (mirror how `triggerSuggestionScan`'s race-narrowing is already exercised, if at all — otherwise assert via absence of thrown/unhandled errors rather than a hard timing assertion).
4. **API routes** (`app.inject`): `GET /:id/retention` is read-only (repeated calls never change any file's mtime or content); `GET .../retention?keepLoops=` previews a different window without persisting anything; `POST /:id/retention/prune` actually removes directories and returns the same shape the trigger path persists; unknown project id → 404; malformed project id shape → 400.

## Ground rules
- Do not modify feature code (`backend/src/**`) — if you find a bug or a signature mismatch while writing tests, report it precisely (file, function, expected vs actual) rather than patching it yourself.
- `npm run typecheck:backend` and the FULL `npm run test:backend` suite must stay green, including `fullLoop.integration.test.ts` — this feature adds a trigger to the same `if (loopComplete)` block other triggers already share, so run the full suite, not just your new file, before reporting done.
- Never wipe the shared `DATA_DIR`; operate only inside your own project ids under `test/.tmp-data`.
- Report which exact exports/route response shapes you tested against, so the safety reviewer can cross-check them against the implementation.
