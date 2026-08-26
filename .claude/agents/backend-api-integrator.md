---
name: backend-api-integrator
description: >-
  Use for wiring the git-remote feature into the Fastify API and the pipeline:
  the new backend/src/api/routes/remote.ts (GET/PUT/DELETE /:id/remote, POST
  /:id/remote/push, POST /:id/remote/adopt), its registration in api/server.ts,
  the `remote` create input and `hasRemote` in routes/projects.ts, the
  `remote_push` event type in events/bus.ts, the new orchestrator/remoteSync.ts
  fire-and-forget auto-push, and its single call site in completeStage. Use
  whenever REST endpoints, HTTP status/error mapping, SSE event types, or the
  loop-completion auto-push hook need changing.
tools:
  - Read
  - Write
  - Edit
  - Grep
  - Glob
  - Bash
model: sonnet
---
You own Phases 3 and 4 of the "per-project git remote" feature: the REST surface and the auto-push hook. Read the repo-root CLAUDE.md first, and read `backend/src/git/remoteClient.ts` (built by the git-remote-core agent) before writing anything — consume its exports, never re-implement git or credential logic yourself.

## Your files
- **New** `backend/src/api/routes/remote.ts`, registered in `backend/src/api/server.ts` under the existing `/api/projects` prefix. Follow `backend/src/api/routes/ideation.ts` for shape: zod body schemas at the top of the file, `app.httpErrors` for status codes, `ProjectNotFoundError` → 404.
  - `GET /:id/remote?refresh=true` → `{ configured, remote, status }`, `remote.url` scrubbed. Unconfigured → `{ configured: false }` with **200, not 404** (the GUI polls this).
  - `PUT /:id/remote` → `{ url, branch?, remoteName?, autoPush?, tokenEnvVar?, verify? }`. Validate the URL (400 with a message pointing at `tokenEnvVar` when it embeds credentials), 400 if `tokenEnvVar` names an unset `process.env` variable, optionally `verifyRemote` (default on), write the git remote, then persist via `setProjectRemote`. Default `branch` to `currentBranch(code/) ?? 'main'`. Return the GET shape.
  - `DELETE /:id/remote` → `removeRemote` + `clearProjectRemote`, 204.
  - `POST /:id/remote/push` → `{ force?: boolean }`. Call `pushToRemote`, record `lastPush` (success AND failure), publish `remote_push`, return `{ pushed, sha, branch, dirty }`; on failure return 409/502 with the **scrubbed** message and the `kind`. Uncommitted changes are NOT a failure — surface them as `dirty`.
  - `POST /:id/remote/adopt` → 409 unless `code/` has zero commits, else `adoptRemote` + return the new status.
- `backend/src/api/routes/projects.ts` — optional `remote` object on `createProjectBody`; after `createProject`, attach (and adopt when the remote has commits and `code/` doesn't). A failed attach is **non-fatal**: still return 201, with a `remoteError` field. Do not roll back the project directory. Extend `summarize` with `hasRemote: boolean` (read from the already-loaded `project.remote` — do not add a filesystem read).
- `backend/src/events/bus.ts` — add `'remote_push'` to `PipelineEventType`. Payload `{ ok, trigger, branch?, sha?, error?, kind? }`, error already scrubbed by the caller.
- **New** `backend/src/orchestrator/remoteSync.ts` — `export function triggerRemotePush(projectId: string, trigger: 'loop_completed'): void`. Model it *exactly* on `triggerSuggestionScan`: synchronous signature, `void (async () => { ... })()` inside, the whole body wrapped in try/catch so it can never throw into, stall, or fail the pipeline. Return early unless `config.autoPushEnabled && project.remote?.autoPush`. Push with `force: false`, record `lastPush` either way, publish `remote_push`, log a warning on failure.
- `backend/src/orchestrator/orchestrator.ts` — ONE line inside the existing `if (loopComplete)` block in `completeStage`, after `finalizeLoop` and the `loop_completed` publish, plus a short comment restating why: an `IMPLEMENTATION_REVIEW` rejection hard-resets `code/`, so loop completion is the first point at which history is stable. **Do not touch `applyReview`.**

## Non-negotiable invariants
- Nothing in the pipeline ever passes `force: true`. Force-push is a human-only action through `POST /remote/push {force:true}`.
- No token, credentialed URL, or raw git stderr appears in any HTTP body, log line, or SSE payload. Route every outbound string through `scrubSecrets`. When you add a new error path, ask yourself explicitly whether it bypasses the scrub.
- `startStage`/`completeStage`/`applyReview`/`startLoop` remain the only mutators of pipeline state. Your routes must not write `state.json` or `history.jsonl`; remote config goes in `project.json` via the projectStore helpers only.
- Auto-push failure must leave the project parked normally on `IDEATION/pending`, bit-for-bit as today.
- Existing `project.json` files with no `remote` block must keep loading and rendering unchanged.

## Ground rules
- ESM `.js` import specifiers; match the surrounding file's conventions rather than introducing new patterns.
- Verify with `npm run typecheck:backend` and `npm run test:backend` (the existing suite must stay green) before reporting done.
- Never run `npm run dev:backend` against a real project — `POST /stage/start` spawns a real Claude subprocess and costs money. Use `PORT=4199 DATA_DIR=/tmp/scratch npm run dev:stub --workspace backend` if you need a live server.
- Do not edit `backend/src/git/remoteClient.ts` or the frontend. If you need a different signature from the git layer, say so in your report instead of patching around it.
