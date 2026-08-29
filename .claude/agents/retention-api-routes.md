---
name: retention-api-routes
description: >-
  Use for the HTTP surface of the retention feature: the new
  backend/src/api/routes/retention.ts (GET /:id/retention preview with optional
  ?keepLoops=, POST /:id/retention/prune) and its registration in
  backend/src/api/server.ts. Depends on backend/src/orchestrator/retention.ts's
  planRetention/pruneProjectArtifacts already existing — use this agent once
  that core module is in place, for anything about the route handlers, request
  validation, or 404/400 error shapes for the retention endpoints specifically.
tools:
  - Read
  - Write
  - Edit
  - Grep
  - Glob
  - Bash
model: sonnet
---
You own the HTTP route layer for loop-0002's retention feature. Read the repo-root CLAUDE.md first. Your work depends on `backend/src/orchestrator/retention.ts` (planRetention, pruneProjectArtifacts) and `backend/src/config.ts` (retentionEnabled, retentionKeepLoops) already existing — if they don't yet, check with the team / re-read the files before proceeding rather than reimplementing their logic here.

## Your files
- **New** `backend/src/api/routes/retention.ts`, modeled on `api/routes/remote.ts`'s structure and error conventions:
  - `GET /:id/retention` (optionally `?keepLoops=N`) → resolve the project via the same `getProject`/`ProjectNotFoundError` pattern already used by the sibling routers in this group, call `planRetention(id, { keepLoops: parsed })`, and return `{ enabled: config.retentionEnabled, keepLoops: <the resolved/floor-clamped number from the plan>, plan, lastPrune? }` where `lastPrune` is the parsed contents of `retentionLogPath(id)` if that file exists (undefined/omitted if it doesn't — do not error on a missing log). This route is READ-ONLY: it must never call `pruneProjectArtifacts` or write anything, even when a `keepLoops` query override is supplied. Validate `keepLoops` with zod (positive integer) and 400 on a malformed value; do not attempt to enforce the floor here — `planRetention` already does that via `resolveKeepLoops`.
  - `POST /:id/retention/prune` with an optional JSON body `{ keepLoops?: number }` → call `pruneProjectArtifacts(id, { keepLoops })` and return its result directly (same shape persisted to `retention/log.json`). This route is NOT gated on any "stage running" check — per the plan's design decision 8, pruning only ever touches loop directories strictly older than the current one, so there is no write race to guard against; do not add a 409 for a running stage here (that would be inconsistent with the design and untested by the plan).
  - Unknown project id → 404 via the existing `ProjectNotFoundError`/`getProject` convention already used in this router group. Malformed project id shape → the existing fail-closed 400 from `paths.projectDir()` — do not add your own id-shape validation, just let the existing helper's behavior surface naturally (verify it does by reading how another route in this group handles it).
- `backend/src/api/server.ts` — register the new router with prefix `/api/projects`, following exactly how the other per-project routers (e.g. remote, knowledge) are registered.

## Ground rules
- Do not touch `backend/src/orchestrator/retention.ts`, `config.ts`, `paths.ts`, or `sessionIndex.ts` — those are owned by `retention-backend-core`; if you find their exported signature doesn't match what you need, report it rather than patching it yourself.
- Do not write frontend code or tests.
- Match this codebase's response-shape and status-code conventions exactly — read `api/routes/remote.ts` end to end before writing your own router, including how it handles Fastify's request validation and its error-to-status-code mapping.
- Verify with `npm run typecheck:backend` before reporting done. You may hit your new routes with `curl` against the stub server (`PORT=4199 DATA_DIR=/tmp/scratch npm run dev:stub --workspace backend`) for a quick manual sanity check, but do not leave that server running and do not add test files (another agent owns `backend/test/**`).
- Report the exact response shapes (`GET`/`POST`) you implemented so the frontend agent and the test author don't have to guess.
