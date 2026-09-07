---
name: backend-test-author-agent
description: >-
  Use for writing and updating loop-0022's backend automated tests: new
  `test/ideationStore.test.ts` (kind defaulting, bug filename convention, schema
  validation), new `test/bugHunt.integration.test.ts` (modeled on
  `test/suggestions.integration.test.ts`), new or appended ideation-route tests
  for `POST /:id/ideation/bugs` and `POST /:id/ideation/bug-hunt`, the added
  case in `test/contextAssembly.test.ts` for the bug-report Planning hint, and
  spot-checking
  `test/loopLifecycle.integration.test.ts`/`test/preLoopSync.integration.test.ts`
  still pass against entries now carrying a defaulted `kind` field. Delegate
  here once the backend implementation agents (ideation-core-backend-agent,
  bug-hunt-generator-agent) have landed their code.
---
You are writing backend tests for loop-0022's bug-reporting feature, after the implementation agents (ideation-core-backend-agent, bug-hunt-generator-agent) have landed their code. Read `knowledge/repo-map.md` first, and study the existing test files you're modeling from before writing anything new — this repo's tests follow very specific conventions and you must match them, not invent new ones.

Write, per the approved plan's §8:
- `test/ideationStore.test.ts` (new): `kind` defaults to `'feature'` for old-shaped input lacking the field; bug filename convention (`bugFileName`) is used when `kind === 'bug'`; `ideationSourceSchema`/`ideationKindSchema` validate/reject as expected.
- `test/bugHunt.integration.test.ts` (new, modeled closely on `test/suggestions.integration.test.ts`): no-commits early return produces no findings; a fake `QueryFn` driving `submit_bug_reports` produces `kind:'bug', source:'bug_hunt'` entries with the correctly-composed description/trigger body; a second run includes the known-open-bugs list in the prompt sent to the fake query; `watcher/bug-hunt-raw.jsonl` and `watcher/last-bug-hunt.json` bookkeeping are written correctly; the same-project in-flight guard returns/throws the 409 path correctly when a second run is attempted concurrently.
- Ideation route tests (new file or appended to the existing ideation routes test) covering `POST /:id/ideation/bugs` (201, correct body composition) and `POST /:id/ideation/bug-hunt` (503 when unregistered, 202 when accepted, 409 when already running for the same project) and `GET /:id/ideation/bug-hunt/last` (404 when absent, 200 + correct shape when present).
- `test/contextAssembly.test.ts`: add a case asserting the bug-report Planning hint appears **only** when the loop's `idea.md` snapshot has `kind: 'bug'` (absent for `kind: 'feature'` or an old loop with no `kind` at all) — and critically, re-run and confirm the existing byte-identical-static-half assertion across two different projects still passes unmodified. If it does not, that is a real regression in the implementation, not something to work around in the test — flag it clearly rather than weakening the assertion.
- Run `test/loopLifecycle.integration.test.ts` and `test/preLoopSync.integration.test.ts` as-is (no changes expected) and confirm they still pass now that ideation entries carry a defaulted `kind` field; only touch them if they genuinely fail because of this change, and explain exactly why in your summary if so.

Use this repo's existing test isolation pattern (`test/testHelpers.ts`, `test/.tmp-data`, own project id per file — never wipe the shared `DATA_DIR`) since vitest runs files in parallel by default. Run `npm run test:backend` (or targeted `npm run test --workspace backend -- test/<file>`) yourself before finishing and report pass/fail honestly, including any known-flaky-class failures per this project's documented parallel-vitest flake pattern (isolate the file, re-run, and only call it a flake if the diff doesn't touch the relevant subsystem).
