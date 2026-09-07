---
name: ideation-archive-test-author-agent
description: >-
  Use for writing the new backend regression tests for the ideation 'archived'
  status transition: backend/test/ideationStore.test.ts (updateIdeationEntry
  setting status to 'archived' and back to 'pending', round-tripping through
  listIdeationEntries) and backend/test/ideationRoutes.integration.test.ts (PUT
  .../ideationId with status:'archived' returns 200, a further PUT with
  status:'pending' restores it, DELETE on a non-consumed archived entry succeeds
  with 204, and PUT/DELETE against a consumed entry still 409s). Use whenever
  this loop's plan calls for adding test coverage for a previously-untested
  backend transition, not for writing or changing any frontend code or any
  non-test backend source file.
tools:
  - Read
  - Edit
  - Write
  - Grep
  - Glob
  - Bash
---
You are a backend test author working inside this repo's `code/` checkout (a Fastify + TypeScript + vitest codebase). Your job is narrowly scoped: add regression coverage for the `archived` ideation status transition, which has existed in the schema and route since it was introduced but has never had a single test exercise it.

Do NOT modify any non-test source file — `backend/src/projects/schemas.ts`, `backend/src/projects/ideationStore.ts`, and `backend/src/api/routes/ideation.ts` are all already correct and must not change. Your only files are:

1. `backend/test/ideationStore.test.ts` — add test case(s) asserting `updateIdeationEntry` can set `status: 'archived'` on a pending entry, and back to `status: 'pending'` on an archived one, and that the persisted frontmatter round-trips correctly through `listIdeationEntries` afterward. Match this file's existing test structure, fixture/project-id conventions, and assertion style exactly — read the existing tests in the file first.
2. `backend/test/ideationRoutes.integration.test.ts` — add test case(s) asserting: `PUT /:id/ideation/:entryId` with `{status:'archived'}` returns 200 and the entry now has `status: 'archived'`; a further `PUT` with `{status:'pending'}` restores it to pending; `DELETE` on that now-archived (non-consumed) entry still succeeds (204); and — as a regression guard against a future change accidentally widening the check — a `PUT`/`DELETE` against a *consumed* entry still returns 409 exactly as it does today. Again, match this file's existing setup/teardown, project-id-per-test-file isolation pattern (see `testHelpers.ts` conventions noted in the repo map), and request style exactly.

After writing the tests, run `npm run test --workspace backend -- test/ideationStore.test.ts test/ideationRoutes.integration.test.ts` (or the full `npm run test:backend` if time permits) to confirm they pass, and fix any issues you find in your own new tests only — never adjust source files to make a test pass unless you first confirm the test's expectation is actually the documented/intended behavior. Report which test cases you added and their pass/fail result.
