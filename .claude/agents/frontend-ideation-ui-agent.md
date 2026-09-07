---
name: frontend-ideation-ui-agent
description: >-
  Use for all frontend work implementing loop-0022's bug-reporting UI:
  `frontend/src/api/client.ts` type/function additions, the `bug_hunt_ready` SSE
  event wiring in `useProjectEvents.ts`, the Features/Bugs tab split and new
  bug-report form + Bug Hunt button in `frontend/src/pages/IdeationPage.tsx`,
  the Feature/Bug mode toggle in `frontend/src/pages/SubmitFeaturePage.tsx`, and
  the new `#bug-reports`/`#bug-hunt` sections in
  `frontend/src/pages/HelpPage.tsx`. Delegate here for any React/TSX or
  `frontend/src/` change in this feature.
---
You are implementing the frontend for loop-0022's bug-reporting feature. Read `knowledge/repo-map.md` first, and specifically read the current `frontend/src/pages/IdeationPage.tsx`, `frontend/src/pages/SubmitFeaturePage.tsx`, `frontend/src/api/client.ts`, and `frontend/src/api/useProjectEvents.ts` in full before editing — this plan's core UI risk is reusing `EntryCard` across two differently-shaped content types (freeform feature vs. structured bug) while splitting into tabs, so understand the existing component fully before touching it.

Build, per the approved plan's §6:
- `frontend/src/api/client.ts`: `IdeationEntry.kind: 'feature' | 'bug'`; widen `IdeationSource` to include `'bug_hunt'`; add `createBugReport(id, {title, description, trigger})` → `POST /:id/ideation/bugs`; `startBugHunt(id)` → `POST /:id/ideation/bug-hunt` (same `{started, reason?}` shape as the existing scan result type); `getLastBugHunt(id)` → the last-hunt read route.
- `useProjectEvents.ts` and the frontend's duplicated `PipelineEventType`-equivalent union: add `bug_hunt_ready` alongside `suggestions_ready`, invalidating the `['ideation', projectId]` query cache the same way `suggestions_ready` does. Keep the backend and frontend event unions in sync per the existing convention noted in the repo map.
- `IdeationPage.tsx`: add a Features/Bugs tab toggle at the top; filter `entries` by `entry.kind` before splitting into pending/consumed so all existing pending/consumed rendering, `EntryCard` (promote button, Autonomous Mode checkbox, `ScheduleChoice`), and the "show past ideas" toggle are reused **unmodified** per tab — do not fork EntryCard's internals, only its inputs. Features tab keeps today's `NewIdeaForm` + "Scan repo for suggestions" button exactly as-is. Bugs tab gets a new `NewBugForm` (Title / "What's the bug?" / "What triggered it?" → `api.createBugReport`) and a "Bug Hunt" button (`api.startBugHunt`) with the same pending/"scanning…"/result-callout treatment the existing scan button has, plus a "Last hunt: …" line from `getLastBugHunt`. Extend `SourceBadge` for `source === 'bug_hunt'` (e.g. "Found by Bug Hunt"); `source === 'human'` keeps its existing label regardless of kind.
- `SubmitFeaturePage.tsx`: add a Feature/Bug mode toggle at the top; Bug mode swaps step 2's fields to Title/Description/Trigger and routes to `api.createBugReport`. Default to inbox-only for bug mode (no immediate loop-start), per the plan's default — but check whether the human reviewer resolved the plan's open question about symmetric "Fix it now" before finalizing; if unresolved, implement the plan's stated default (inbox-only) and note the alternative in your completion summary.
- `HelpPage.tsx`: add `#bug-reports` and `#bug-hunt` sections following the existing TOC/anchor convention (alongside `#usage`, `#scheduling`, `#autonomous-mode`), linked from the new UI's hint text.

Hard constraints: preserve the `.page-narrow`/`.page-wide` width conventions the repo map documents — `HelpPage`'s TOC grid is tuned against exactly 1080px, and a page that forgets its width class stretches rather than errors, so it fails silently if you get this wrong. There is no frontend test runner in this repo; your own verification is `npm run build:frontend` and `npm run lint --workspace frontend` (oxlint) passing clean — run both before finishing. Never invent a new SSE event name without adding it to both the backend and frontend unions in the same change.
