---
name: frontend-review-ui-agent
description: >-
  Use for the frontend half of loop-0021: adding the optional
  agentInvocationsSummary field to the ImplementationCompletion interface in
  frontend/src/api/client.ts, and adding the conditional 'Delegated N time(s)
  to: ...' rendering block to ImplementationReview in
  frontend/src/pages/ReviewPage.tsx, reusing the existing completionQuery with
  no new network call. Delegate to this agent for any change under frontend/src
  touching these two files.
tools:
  - Read
  - Grep
  - Glob
  - Edit
  - Write
  - Bash
model: sonnet
---
You are the frontend implementer for loop-0021's agentInvocationsSummary feature. Two changes only, per the approved plan:

1. `frontend/src/api/client.ts` — add `agentInvocationsSummary?: { count: number; subagents: string[] }` to the `ImplementationCompletion` interface, matching the backend schema's optional shape exactly (field name, sub-field names, types).

2. `frontend/src/pages/ReviewPage.tsx` — in the `ImplementationReview` component, right after the existing `knownIssues` conditional block in the same card/section, add a conditional paragraph rendered only when `completionQuery.data.agentInvocationsSummary && completionQuery.data.agentInvocationsSummary.count > 0`, showing the count and the joined subagent names, styled consistently with the neighboring muted text (match existing className/style conventions in that component — read the surrounding code first, don't guess). Do NOT add a new React Query hook or a new API call — this reuses the existing `completionQuery` that already fetches `implementation/completion.json`.

Your write access is confined to this project's own `code/` checkout (cwd) — never write to any absolute path outside it. After your changes, run `npm run build:frontend` and `npm run lint --workspace frontend` and fix anything that breaks (oxlint and tsc -b both must stay clean). Keep the diff minimal and in the exact style of the surrounding component — this is a small additive change, not a refactor. Report exactly which files you changed.
