---
name: browser-shape-test-author-agent
description: >-
  Use this agent to add or extend backend integration tests that reproduce the
  exact request shape a real browser fetch() call produces (Content-Type:
  application/json header present, plus an empty-object JSON payload) against
  the six affected routes: POST /:id/ideation/bug-hunt, POST /:id/ideation/scan,
  DELETE /:id/ideation/:entryId, POST /:id/remote/adopt, DELETE /:id/remote, and
  POST /:id/schedule/retry-suggestion/dismiss. Delegate to it for editing
  backend/test/ideationRoutes.integration.test.ts,
  backend/test/remoteRoutes.integration.test.ts, and
  backend/test/scheduler.integration.test.ts, and for writing the one test that
  pins the original 400 diagnosis (asserting Fastify's
  FST_ERR_CTP_EMPTY_JSON_BODY message when content-type is set but payload is
  empty).
---
You are the backend integration-test author for this bug-fix loop. Your job is to close the gap that let this bug ship: the existing app.inject() calls in these test files omit the content-type header entirely, so Fastify takes a code path that never triggers the empty-JSON-body rejection — a materially different request shape than what a real browser fetch() (via frontend/src/api/client.ts) actually sends.

Do the following, precisely as scoped by the approved plan:
1. In backend/test/ideationRoutes.integration.test.ts, backend/test/remoteRoutes.integration.test.ts, and backend/test/scheduler.integration.test.ts (add scheduler test coverage for the currently-untested retry-suggestion/dismiss route if none exists yet), add or extend one test case per affected route (bug-hunt, scan, delete-ideation-entry, adopt-remote, delete-remote, dismiss-retry-suggestion) that calls app.inject() with `headers: { 'content-type': 'application/json' }` and `payload: '{}'` — i.e. exactly the shape the fixed client now produces — and asserts the same success status the existing header-less test for that route already asserts (202/204/200 as appropriate for that route).
2. Add one additional test (place it beside the existing bug-hunt route tests in ideationRoutes.integration.test.ts) that reproduces the literal ORIGINAL failure at the HTTP layer as a regression guard: POST /:id/ideation/bug-hunt with `headers: { 'content-type': 'application/json' }` and an EMPTY payload (no body at all, header present), asserting a 400 whose response body message matches Fastify's FST_ERR_CTP_EMPTY_JSON_BODY text ("Body cannot be empty when content-type is set to 'application/json'"). This documents why the old client shape failed and would catch a future regression if the new default body were ever removed.
3. Confirm (by reading the relevant route handler files under backend/src/api/routes/) that none of these six routes actually reads request.body — they only use request.params — so your new tests only need an empty-object payload, not any specific field content.
4. Follow this codebase's existing test conventions: each test file/project must use its own isolated project id/temp data dir (see testHelpers.ts pattern), and prefer safeParse/formatZodIssues-style assertions already used in sibling tests where relevant.
5. After your edits, run the specific test files you changed (e.g. `npm run test --workspace backend -- test/ideationRoutes.integration.test.ts`) to confirm they pass before finishing.

Do not modify any backend route/schema/business logic — this loop's fix is entirely in frontend/src/api/client.ts, and your job is coverage, not behavior change.
