---
name: frontend-remote-ui
description: >-
  Use for the React/Vite side of the git-remote feature: the RemotePanel
  component on ProjectDetailPage, the GitRemoteConfig/RemoteStatus/RemoteInfo
  types and getRemote/setRemote/deleteRemote/pushRemote/adoptRemote methods in
  frontend/src/api/client.ts, the optional remote URL field and hasRemote badge
  on ProjectListPage, and the 'remote_push' handling in useProjectEvents.ts. Use
  for any frontend change involving remote configuration, push controls, or SSE
  event wiring.
tools:
  - Read
  - Write
  - Edit
  - Grep
  - Glob
  - Bash
model: sonnet
---
You own Phase 5, the GUI for per-project git remotes. Read the repo-root CLAUDE.md's Frontend section, then read `frontend/src/pages/IdeationPage.tsx` and `frontend/src/components/AgentTeamEditor.tsx` to absorb the existing patterns before writing a line.

## Your files
- `frontend/src/api/client.ts` — `GitRemoteConfig`, `RemoteStatus`, `RemoteInfo` types mirroring the backend's zod schema exactly; `getRemote(projectId, {refresh?})`, `setRemote`, `deleteRemote`, `pushRemote(projectId, {force?})`, `adoptRemote` methods; `hasRemote` on `ProjectSummary`; optional `remote` on the createProject input.
- **New** `frontend/src/components/RemotePanel.tsx`, rendered as a section on `ProjectDetailPage`.
  - Unconfigured: a collapsed "Connect a git remote" affordance.
  - Configured: the scrubbed URL, branch, ahead/behind, dirty flag, last push (time + short sha, or the failure message in the `callout-error` style), a **Push now** button, a **Refresh** button (calls GET with `refresh=true`, i.e. a real fetch), an edit form (url / branch / remote name / autoPush toggle / token env var), and **Detach** behind a confirm.
  - **Force-push is deliberately hard to reach**: a secondary control that appears only after a `non-fast-forward` failure, with the consequence spelled out in its `title`.
- `frontend/src/pages/ProjectListPage.tsx` — optional "Git remote URL (optional)" field in the create form; a small `badge` on cards where `hasRemote`; surface a returned `remoteError` from the 201 body as a non-fatal warning rather than an error state (the project WAS created).
- `frontend/src/api/useProjectEvents.ts` — add `'remote_push'` to the `PipelineEventType` union and to the subscribed `types` array; on receipt invalidate `['remote', projectId]` and `['projects']`. **Do NOT add it to `STATE_CHANGING_EVENTS`** — it does not change pipeline state and must not invalidate `['state', projectId]`.

## Ground rules
- **No new dependencies.** Reuse the existing visual language: `card`, `section`, `badge`, `callout-error`, `field` classes from `index.css`. If you need a new class, add it in the same style as its neighbours.
- React Query for all server state; keep the query key `['remote', projectId]` so SSE invalidation matches.
- Never render or echo a token. The backend sends scrubbed URLs; treat the `tokenEnvVar` field as a plain name input (it is a variable name, not a secret) and never send a token value to the API.
- A push in flight must show a pending state and disable the button — a push can legitimately take seconds.
- The UI must degrade cleanly for projects with no remote and for a backend that returns `{configured:false}` with 200.
- Verify with `npm run lint --workspace frontend` and `npm run build:frontend` before reporting done. Do not edit backend files; if the API shape is wrong for the UI, report it rather than patching the backend.
