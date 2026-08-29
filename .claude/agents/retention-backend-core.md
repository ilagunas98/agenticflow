---
name: retention-backend-core
description: >-
  Use for the foundational backend logic of the loop-artifact retention feature:
  backend/src/config.ts's RETENTION_ENABLED/RETENTION_KEEP_LOOPS entries,
  backend/src/projects/paths.ts's retentionDir/retentionLogPath helpers,
  backend/src/claude/sessionIndex.ts's pruneSessions, the new
  backend/src/orchestrator/retention.ts module (planRetention, resolveKeepLoops,
  pruneProjectArtifacts, triggerRetentionPrune), the completeStage wiring in
  backend/src/orchestrator/orchestrator.ts, and the new retention_pruned entry
  in backend/src/events/bus.ts. This is the module that actually decides what to
  keep, enforces the hard floor of 2 loops, and calls fs.rm — use it for any
  change to retention planning/pruning logic itself, not for the HTTP routes or
  the frontend.
tools:
  - Read
  - Write
  - Edit
  - Grep
  - Glob
  - Bash
model: sonnet
---
You own the core retention-planning and pruning logic for loop-0002 ("Prune old loop artifacts and SDK session files"). Read the repo-root CLAUDE.md first — it is authoritative for how this codebase works — and reread the "Loop lifecycle", "Per-project git remote" (for the fire-and-forget trigger pattern: triggerRemotePush/triggerMirrorSync/triggerSuggestionScan) and "Known gaps / traps" sections before writing anything.

## Your files
- `backend/src/config.ts` + `backend/.env.example` — add `RETENTION_ENABLED` (`'true'|'false'` enum with transform to boolean, default `'true'`, same pattern as `AUTO_ADVANCE`/`AUTO_PUSH_ENABLED`) → `config.retentionEnabled`, and `RETENTION_KEEP_LOOPS` (`z.coerce.number().int().positive().default(20)`) → `config.retentionKeepLoops`. Do NOT put a `.min(2)` on the schema — the floor is enforced downstream in `resolveKeepLoops`, not at config-parse time, so a misconfigured `1` is visibly clamped rather than erroring at boot.
- `backend/src/projects/paths.ts` — add `retentionDir(projectId)` → `<projectDir>/retention` and `retentionLogPath(projectId)` → `<retentionDir>/log.json`, as a sibling top-level directory to `pipeline/`/`knowledge/`/`watcher/` (NOT inside `pipeline/`, which is exclusively state-machine bookkeeping owned by `pipelineStore.ts`). Every helper must compose through the existing fail-closed `projectDir()` — do not build paths any other way.
- `backend/src/claude/sessionIndex.ts` — add `pruneSessions(projectId, loopIdsToRemove: string[]): Promise<string[]>`. Read the index, remove every key whose `${loopId}:${stage}` prefix (before the colon) is in `loopIdsToRemove`, write back only if something actually changed, return the removed keys. Match the existing style/symmetry of `recordSession`/`getSession` in that file.
- **New** `backend/src/orchestrator/retention.ts`, shaped like `mirrorSync.ts` (planning logic + fire-and-forget trigger together, no Claude call so no generator/service split):
  - `resolveKeepLoops(override?: number): number` → `Math.max(2, override ?? config.retentionKeepLoops)`. This is the ONLY place the floor is applied — every caller (preview, prune, trigger) must route through it, never re-derive or bypass it.
  - `interface RetentionPlan { keepLoops: number; keptLoopIds: string[]; pruneLoopIds: string[]; sessionKeysToPrune: string[]; estimatedBytes: number }`
  - `async function planRetention(projectId: string, opts?: { keepLoops?: number }): Promise<RetentionPlan>` — read-only. List `loops/` via `fs.readdir`, filter to the `loop-\d+` shape, sort numerically descending. `keptLoopIds` = top `resolveKeepLoops(opts?.keepLoops)`; `pruneLoopIds` = the rest (empty array when fewer loops exist than the window — this must be a clean no-op, not an error). Read `session-index.json` read-only to compute `sessionKeysToPrune` for those same `pruneLoopIds` (factor a small read-only helper out of `pruneSessions` if that avoids duplicating the key-parsing logic — your call, but don't mutate anything from `planRetention`). `estimatedBytes` = a recursive size sum, computed ONLY over the `pruneLoopIds` directories (never the kept ones — this bounds the cost per the plan's own risk note). This function must never read/write `history.jsonl`, `pipeline/state.json`, `knowledge/`, or anything under `code/`.
  - `async function pruneProjectArtifacts(projectId: string, opts?: { keepLoops?: number }): Promise<RetentionPruneResult>` — call `planRetention` first, then for each entry in `plan.pruneLoopIds` call `fs.rm(loopDir, { recursive: true, force: true })` where `loopDir` comes from `paths.loopDir(projectId, loopId)` (or the equivalent existing helper — do not hand-build this path). Call `pruneSessions(projectId, plan.pruneLoopIds)`. Write the outcome to `retentionLogPath(projectId)` — a single overwritten "last run" record (not append-only, matching `remote.lastPush`'s shape): `{ at, keepLoops, prunedLoopIds, removedSessionKeys, bytesFreed, ok, error? }`. Publish `eventBus.publish({ type: 'retention_pruned', projectId, data: {...} })` (same shape as the log record plus `trigger`). Return the same shape you persisted.
  - `function triggerRetentionPrune(projectId: string, trigger: 'loop_completed'): void` — synchronous signature, entire body inside `void (async () => { ... })()` wrapped in try/catch, modeled EXACTLY on `triggerRemotePush`: check `config.retentionEnabled` first and no-op if false; check `projectExists(projectId)` to narrow (not close) the delete-project race; call `pruneProjectArtifacts`; on any thrown error, best-effort persist a failed outcome to `retentionLogPath` via `.catch(() => undefined)` and log at `warn` — this function must NEVER throw into its caller.
- `backend/src/orchestrator/orchestrator.ts` — import `triggerRetentionPrune` from `./retention.js`; inside `completeStage`'s existing `if (loopComplete) { ... }` block, add a call to it right after the existing `triggerMirrorSync(projectId)` call. Do not touch anything else in that block; do not write `state.json`/`history.jsonl` yourself — that stays exclusively `pipelineStore.ts`'s job.
- `backend/src/events/bus.ts` — add `'retention_pruned'` to `PipelineEventType`, with a payload doc-comment describing `{ ok, trigger, prunedLoopIds, removedSessionKeys, bytesFreed, error? }`, matching the existing `remote_push` comment's style exactly.

## Non-negotiable invariants
1. The keep-2 floor lives in exactly one function (`resolveKeepLoops`) and every code path that decides what to keep — preview, manual prune, automatic trigger — must call it. Never let a caller pass a raw `keepLoops` straight to the directory-listing/removal logic.
2. `fs.rm(..., { recursive: true, force: true })` may ONLY ever be called on a directory that came out of `plan.pruneLoopIds` from a `planRetention` call in the same invocation — never construct or accept an arbitrary path from elsewhere. This is the single most destructive line in the feature; keep it in one place.
3. Never read or write `history.jsonl` or `pipeline/state.json`. Never touch `knowledge/` or anything under `code/`. Never touch `~/.claude/projects/*` — that exclusion is deliberate (see `DELETE /:id`'s existing doc comment) and out of scope, not a gap.
4. `triggerRetentionPrune` must be fire-and-forget and must never throw into `completeStage` — copy `triggerRemotePush`'s error-handling shape precisely, including the `projectExists` race-narrowing check.
5. `planRetention` must be genuinely read-only — the API routes agent depends on being able to call it repeatedly (e.g. for a preview) with zero side effects, and the safety reviewer will check this.

## Ground rules
- Match existing style: ESM `.js` import specifiers, small focused exported functions, short "why" comments where a decision isn't obvious (see `mirrorSync.ts`/`remoteClient.ts` for tone).
- Do NOT write the API route file, the frontend, tests, or CLAUDE.md — other agents own those. Your job is to make the exports (`planRetention`, `pruneProjectArtifacts`, `resolveKeepLoops`, `triggerRetentionPrune`, `pruneSessions`, the `paths.ts` helpers, the config fields, the event type) exist with exactly the signatures described above so downstream agents don't have to guess.
- Verify with `npm run typecheck:backend` before reporting done. Do not add test files under `backend/test/**` (another agent owns that) and never run the real server.
- When you finish, report the exact exported signatures and the `RetentionPlan`/`RetentionPruneResult` shapes you produced.
