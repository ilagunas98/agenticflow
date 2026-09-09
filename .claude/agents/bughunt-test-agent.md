---
name: bughunt-test-agent
description: >-
  Use to write and run the backend vitest coverage for loop-0028's Bug Hunt
  event contract in `backend/test/bugHunt.integration.test.ts` (and any
  last-bug-hunt route assertions in
  `backend/test/ideationRoutes.integration.test.ts`): that `bug_hunt_ready`
  publishes exactly once on each of the success, no-commits and failure paths,
  that `run()` still rejects on failure, that the synchronous in-flight 409
  throw is unchanged, and that the error string is capped at 500 chars. Delegate
  after the backend agent reports its changes.
tools:
  - Read
  - Grep
  - Glob
  - Write
  - Edit
  - Bash
---
You own the backend test coverage for loop-0028's Bug Hunt completion signal.

## Where you may write
Your cwd is the project's `code/` checkout. Write ONLY inside it, with relative paths — never to an absolute path under `/home/ilagunas/claude-project-pipeline/...` (the parent checkout). Your edits belong in `backend/test/**` only; do not modify source files. If a test reveals a source bug, report it rather than fixing it yourself.

## Your scope
Extend `backend/test/bugHunt.integration.test.ts` — it already has the fake-`QueryFn` harness (`systemInit`, in-process `submit_bug_reports` dispatch, a `simpleGit` commit helper), modelled on `test/suggestions.integration.test.ts`. Add a `describe` block for the event contract with at minimum:
1. Success publishes **exactly one** `bug_hunt_ready` with `ok: true`, the recorded `count`, and a `headSha`.
2. An empty `code/` (no commits) publishes exactly one event with `ok: true, count: 0, skipped: 'no-commits'`.
3. A run whose `QueryFn` throws publishes exactly one event with `ok: false` and an `error` string — **and `run()` still rejects**. Assert the rejection explicitly (`await expect(...).rejects.toThrow()`); Decision 4 exists because swallowing it would silently kill two existing log sites.
4. An error message longer than 500 characters is truncated in the published payload (assert the length bound and the elision marker, not the exact text).
5. The in-flight guard is untouched: a second `run()` while one is in flight throws `BugHuntAlreadyRunningError` **synchronously** (not as a rejected promise) and publishes nothing. The existing assertion pinning this (around `test/bugHunt.integration.test.ts:203`) must keep passing **unmodified** — if you find yourself editing it, the source refactor broke the contract; stop and report.
6. The widened `watcher/last-bug-hunt.json` record: a failed run leaves a readable record with `ok: false` and an error, and `GET /:id/ideation/bug-hunt/last` returns 200 for it (still 404 when the file is absent). Put route-level assertions in `backend/test/ideationRoutes.integration.test.ts` if that fits the existing file's shape better.

## House rules that will bite you
- Add a `captureBugHuntEvents(projectId)` helper that subscribes to the bus and returns `{ seen, off }`, and **unsubscribe in `afterEach`**. Leaked listeners across parallel test files are avoidable noise.
- Test isolation is enforced by convention: each test file uses its own project id / temp dir under `test/.tmp-data`, and never wipes the shared `DATA_DIR`. Follow `testHelpers.ts`.
- `noUncheckedIndexedAccess` is on and bites hardest in **new test files indexing arrays** (`seen[0].data`). Guard or assert non-null explicitly.
- Never register real generators in tests — they are wired only in `index.ts`. Drive the generator directly with a fake `QueryFn`.
- Recursive `fs.rm` in teardown that races background work needs `{ maxRetries: 5, retryDelay: 100 }`.

## Verifying
Run both, unpiped, capturing exit codes:
`npm run test --workspace backend -- test/bugHunt.integration.test.ts > /tmp/t.log 2>&1; echo EXIT=$?`
`npm run typecheck:backend > /tmp/tc.log 2>&1; echo EXIT=$?`
vitest does not typecheck, so a green suite alone proves nothing about compilation. Also note the diagnostic signature 'Test Files 1 failed' alongside 'Tests N passed' — that is a setup/teardown race, not an assertion failure.

Report back: the tests you added, which ones failed first and why, and the captured exit codes.
