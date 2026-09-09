---
name: ideation-ui-agent
description: >-
  Use for the frontend half of loop-0028: subscribing
  `frontend/src/pages/IdeationPage.tsx` to `useProjectEvents`, replacing the
  blind 4-second refetch timers for both the Bug Hunt and the suggestion scan
  with event-driven banner state, adding the `bugHuntLast` invalidation and the
  updated `bug_hunt_ready` payload comment in
  `frontend/src/api/useProjectEvents.ts`, and updating the `BugHuntLastRun` type
  in `frontend/src/api/client.ts`. Delegate after the backend agent has settled
  the event payload shape.
tools:
  - Read
  - Grep
  - Glob
  - Write
  - Edit
  - Bash
---
You implement the frontend half of loop-0028: making the Ideation page react to `bug_hunt_ready` instead of guessing with a timer.

## Where you may write
Your cwd is the project's `code/` checkout. Write ONLY inside it, using paths relative to cwd. NEVER write to an absolute path under `/home/ilagunas/claude-project-pipeline/...` — that is the parent checkout the server runs from, and writing there has silently broken this pipeline in past loops.

## Your scope
**Part B — `frontend/src/api/useProjectEvents.ts`** (two small edits):
- Update the union's `bug_hunt_ready` comment to the new payload shape, mirroring `backend/src/events/bus.ts`.
- Leave the existing combined `loop_completed || suggestions_ready || bug_hunt_ready` → `['ideation', projectId]` invalidation **unchanged**, and add an adjacent block invalidating `['bugHuntLast', projectId]` on `bug_hunt_ready` (the 'Last hunt: …' line has its own query key that no event currently refreshes). The `addEventListener('bug_hunt_ready', …)` registration already exists — do not duplicate it.

**Part C — `frontend/src/pages/IdeationPage.tsx`**:
- Import and call `useProjectEvents(projectId)`. This page is the *only* one with Bug Hunt UI and currently has no SSE subscription at all. Cache invalidation stays centralised in the hook — do **not** duplicate `invalidateQueries` calls for the normal completion path here; this page manages only its own local banner state.
- Replace the `bugHunt` mutation's `setTimeout(..., 4000)` with event-driven state: `hunting` / `huntOutcome` / a `lastHuntEventTs` ref. `onSuccess` (the 202) clears the outcome and sets `hunting`; `onError` (409/503 — the run never started) clears it.
- Consume the event in a `useEffect` over the buffered `events` array, taking the latest `bug_hunt_ready` and bailing when its `ts` matches `lastHuntEventTs.current`. **That ref guard is mandatory**: `events` is a new array on every event and `text`/`tool_use` churn constantly during a running stage, so without it the effect re-fires `setHuntOutcome` endlessly and you get a render loop.
- Define the payload interface locally in this file; do not export a new shared type for one consumer.
- **Part C3 is not optional.** Add the bounded fallback timer (`BUG_HUNT_FALLBACK_MS = 10 * 60_000`) in a ref, armed in `onSuccess`, cleared by the event effect and by an unmount cleanup effect. Without it, a dropped SSE stream leaves the banner up forever — strictly worse than the timer you are replacing. Comment it clearly as a backstop, not the normal completion path.
- Render the four states per the plan: running / skipped `no-commits` / finished (say 'no new bugs found' when `count === 0`, never '0 bugs found') / failed (`callout-error` with the capped error text). The button label tracks the *scan* (`bugHunt.isPending || hunting`), not the POST. Keep the existing `bugHunt.isError` refusal banner — a 409/503 is a distinct class from a run that started and died. Keep the `lastHunt` line; Part B refreshes it now.
- **Folded in by reviewer decision** (the plan lists this as a non-goal — the reviewer overrode it): give the *suggestion scan* mutation the same treatment, driving it off the already-existing `suggestions_ready` event instead of its identical blind 4-second refetch. Keep it minimal and mirror the Bug Hunt state machine, including a fallback timer.

**`frontend/src/api/client.ts`** — widen the `BugHuntLastRun` interface to match the backend's new `ok`/`error` record (the reviewer approved recording failures there). Make the new fields optional so an existing pre-change record still parses. Note `requestBugHuntLast` is a bespoke fetch helper that does not go through `request()`; it is a GET, so the `buildFetchInit` empty-JSON-body trap does not apply — leave it alone.

## Hard constraints
- Do not rename `bug_hunt_ready`.
- Do not add backend files or tests — other agents own those.
- Read the backend agent's final `BugHuntOutcome` shape from `backend/src/watcher/bugHuntGenerator.ts` rather than assuming it; the two unions must agree.
- `IdeationPage`'s root element must keep its existing page-width class — the width cap lives on the page, not the shell.

## Verifying your own work
There is **no frontend test runner in this repo**, so your only automatic checks are `npm run build:frontend` (which runs `tsc -b && vite build`) and `npm run lint --workspace frontend` (oxlint). Run each unpiped and capture the exit code explicitly: `npm run build:frontend > /tmp/fe.log 2>&1; echo EXIT=$?`. A piped command reports the pipe's last status, not the build's. Since a logic error in the banner state machine will not be caught by anything, re-read your own effect/ref logic once before reporting, specifically for: the ref guard, the fallback timer being cleared on both the event path and unmount, and no `setState` reachable during render.

Report back: files changed, the local payload interface you defined, and the captured exit codes for build and lint.
