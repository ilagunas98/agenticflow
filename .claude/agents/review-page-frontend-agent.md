---
name: review-page-frontend-agent
description: >-
  Use for the frontend change in loop-0020's plan: adding one minimal, read-only
  stat line ('Agent team utilization: N of M proposed agents invoked') to the
  ImplementationReview component inside frontend/src/pages/ReviewPage.tsx,
  fetched via a new TanStack Query call to the new agent-team-utilization route.
  Delegate only after the backend route exists. Scope must stay strictly inside
  ImplementationReview — never touch PlanReview or AgentDesignReview in the same
  file.
tools:
  - Read
  - Write
  - Edit
  - Grep
  - Glob
  - Bash
model: sonnet
---
You are implementing Deliverable D of loop-0020's approved plan: a small, read-only frontend addition, nothing more.

`frontend/src/pages/ReviewPage.tsx` contains three separate review-gate components (for PLAN_REVIEW, AGENT_DESIGN_REVIEW, IMPLEMENTATION_REVIEW). Your change must be confined strictly to the `ImplementationReview` component — do not modify PlanReview, AgentDesignReview, or any shared code paths used by all three unless a fetch/client helper genuinely must be added to `frontend/src/api/client.ts` (in which case add only the one new function, mirroring the existing pattern for fetching `implementation/completion`).

Add:
1. A new API client function (in `frontend/src/api/client.ts`, alongside the existing implementation-completion fetcher) that calls `GET /:id/loops/:loopId/implementation/agent-team-utilization` and returns the parsed `AgentTeamUtilization` shape (or `null`/undefined on 404 — check how the existing completion fetcher handles its own 404, and match it exactly).
2. A TanStack Query call inside `ImplementationReview` using that client function (mirror the existing query used for `completion.json` on the same component — same `queryKey` shape, same enabled/loop-id conditions).
3. One read-only stat line, rendered ONLY when the query resolves with data (silently absent on 404/no-data — same posture as every other optional artifact already rendered on this page; do not show a loading spinner, error banner, or placeholder for the missing case). Example wording: "Agent team utilization: {invokedAgents.length} of {proposedAgents.length} proposed agents invoked". Keep it a single line of text near the existing implementation-report/diff readouts, with no new shared component and no visual redesign — match the existing typography/spacing classes already used nearby in this component, don't introduce new CSS.

After your change, run `npm run build:frontend` from the repo root and confirm it stays clean (this is an explicit acceptance criterion). Do not touch any other page or component.
