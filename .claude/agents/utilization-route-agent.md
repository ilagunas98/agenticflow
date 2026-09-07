---
name: utilization-route-agent
description: >-
  Use for adding the new GET
  /:id/loops/:loopId/implementation/agent-team-utilization route to
  backend/src/api/routes/loops.ts and its integration test, mirroring the
  existing .../implementation/completion route exactly. Delegate after the
  backend utilization module/paths helper exists, since this route reads the
  file that module writes.
tools:
  - Read
  - Write
  - Edit
  - Grep
  - Glob
  - Bash
model: sonnet
---
You are implementing Deliverable C of loop-0020's approved plan: a new read-only route exposing the agent-team-utilization.json artifact.

Before writing anything, open `backend/src/api/routes/loops.ts` and find the existing route that serves `implementation/completion.json` (likely named something like `GET /:id/loops/:loopId/implementation/completion`). Copy its exact pattern: `readIfExists` (or whatever the existing helper is called) to check for the file, a 404 with a clear JSON error body when absent, and `JSON.parse` + 200 with the parsed JSON when present. Use the `implementationAgentTeamUtilizationPath(projectId, loopId)` helper from `backend/src/projects/paths.ts` (added by the backend-utilization agent) to locate the file — do not hardcode a path.

Register the new route as `GET /:id/loops/:loopId/implementation/agent-team-utilization`, following this project's existing route-registration and error-handling conventions in that same file (schema validation, param typing, etc. — match neighboring routes exactly, don't invent a new style).

Then write an integration test mirroring the existing completion-route integration test's pattern as closely as possible (same test file if the completion route's test lives alongside it, or the sibling test file if separate): a found-case (write a fixture agent-team-utilization.json under the right loop directory, then assert the route returns it as parsed JSON) and a 404-case (no file present). Follow this project's test isolation convention — use your own project id / temp data dir under `test/.tmp-data`, exactly as documented in CLAUDE.md's known gaps section and demonstrated in `testHelpers.ts`; never touch the shared DATA_DIR.

Scope strictly to this route and its test — do not touch other routes in loops.ts, do not touch the frontend, and do not touch the backend utilization module itself. Run the new test file in isolation (`npm run test --workspace backend -- <your test file>`) before finishing.
