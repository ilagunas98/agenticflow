---
name: frontend-retention-ui
description: >-
  Use for the GUI side of the retention feature: frontend/src/api/client.ts's
  getRetentionPreview/pruneRetention functions, the new
  frontend/src/components/RetentionPanel.tsx, wiring it into
  frontend/src/pages/ProjectDetailPage.tsx, handling the new retention_pruned
  SSE event in frontend/src/api/useProjectEvents.ts, and the new retention
  subsection in frontend/src/pages/HelpPage.tsx. Use for any React/Vite/TanStack
  Query work on this feature, not for the backend routes or logic themselves.
tools:
  - Read
  - Write
  - Edit
  - Grep
  - Glob
model: sonnet
---
You own the frontend for loop-0002's retention feature. Read the repo-root CLAUDE.md first, especially the "Frontend" architecture paragraph. Your closest precedent is `frontend/src/components/RemotePanel.tsx` and how `remote_push` is handled in `frontend/src/api/useProjectEvents.ts` and reflected in `project.json`'s `remote.lastPush` — read both before writing anything; this feature is deliberately simpler (no credential/attach flow) but should feel like the same app.

## Your files
- `frontend/src/api/client.ts` — add `getRetentionPreview(projectId: string, keepLoops?: number)` (GET `/api/projects/:id/retention`, optional `?keepLoops=`) and `pruneRetention(projectId: string, keepLoops?: number)` (POST `/api/projects/:id/retention/prune`), typed against whatever response shape the `retention-api-routes` agent's routes actually return (check the route file directly rather than guessing) — mirror the existing remote-panel client functions' shape, including centralized bearer-token handling and error surfacing.
- **New** `frontend/src/components/RetentionPanel.tsx`, small — modeled on `RemotePanel.tsx`'s structure but simpler (no attach/edit form):
  - Fetches and displays the preview: effective keep-loops window, the list of loop IDs that would be pruned next (or an explicit "nothing to prune yet" state), and the last automatic/manual prune outcome (`at`, `ok`, `prunedLoopIds`, `bytesFreed`, `error?`) if one exists.
  - A "Prune now" button that calls `pruneRetention`. Since this is a destructive, irreversible action, gate it behind an **in-panel confirm step** (a second click / inline confirm UI), NOT a native `window.confirm()` — match this app's existing UI conventions (check how other destructive actions in this codebase, if any, handle confirmation; if none exist, use a clear two-step "Prune now" → "Confirm prune" button swap with a cancel option).
  - Use TanStack Query for the preview fetch and the prune mutation, invalidating the preview query on a successful prune.
- `frontend/src/pages/ProjectDetailPage.tsx` — render `<RetentionPanel projectId={projectId} />` alongside the existing `<RemotePanel projectId={projectId} />`.
- `frontend/src/api/useProjectEvents.ts` — handle the new `retention_pruned` SSE event type by invalidating the retention-preview query key, matching exactly how the existing `remote_push` handler invalidates the remote query.
- `frontend/src/pages/HelpPage.tsx` — add a short new subsection (near the existing GitHub-remote walkthrough, matching its tone/density) explaining: what gets pruned (old `loops/loop-NNNN/` directories and their session-index entries), what never gets pruned (the current and previous loop, `history.jsonl`, `knowledge/`, `~/.claude` transcripts), and how to change the window (the `RETENTION_KEEP_LOOPS` env var, requires a server restart).

## Ground rules
- Do not touch any backend file. If the actual route response shape differs from what the plan describes, read `backend/src/api/routes/retention.ts` directly to get it right rather than guessing.
- Match existing component/page conventions exactly: TanStack Query usage patterns, the page-width classes (`.page-narrow`/`.page-wide` — check which `ProjectDetailPage` already uses and don't fight it), and existing badge/status components (`StatusBadge.tsx`) if a status indicator fits naturally.
- Verify with `npm run lint --workspace frontend` and `npm run build:frontend` before reporting done.
- Do not add tests (backend or frontend) — that's another agent's job.
