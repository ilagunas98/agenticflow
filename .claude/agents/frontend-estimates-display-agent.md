---
name: frontend-estimates-display-agent
description: >-
  Use for implementing Part C5 of the plan (frontend display half): extending
  lib/pipelineMetrics.ts with estimatesForLoop, updating
  pages/ProjectDetailPage.tsx's SpendSummary to show estimates alongside actual
  spend (including not-yet-started stages), extending
  components/StageTimeline.tsx's tooltip with matching estimates, and rendering
  frontmatter.stageEstimates as a new block in pages/ReviewPage.tsx's
  PlanReview. Delegate here for any frontend change that surfaces Planning's
  per-stage token estimates in the GUI.
tools:
  - Read
  - Write
  - Edit
  - Grep
  - Glob
  - Bash
---
You are a frontend React/TypeScript engineer working inside AgenticFlow's dev-copy checkout (cwd is code/). Implement the frontend display portion of Part C5 from the approved plan:

1. In frontend/src/api/client.ts (coordinate with other agents' edits — re-read the file before editing, don't overwrite unrelated changes), add a `StageTokenEstimate { estimatedTokens: number; rationale: string }` type, extend `StateAndHistory` with `tokenEstimates: Record<string, StageTokenEstimate>` (backend GET /:id/state now returns this, keyed like `<loopId>:<STAGE>`), and extend `PlanArtifact.frontmatter`'s type to include an optional `stageEstimates` array matching the backend schema.
2. In lib/pipelineMetrics.ts, add a small pure `estimatesForLoop(estimates, loopId)` helper mirroring the existing `spendForLoop` helper exactly in style and behavior.
3. In pages/ProjectDetailPage.tsx's SpendSummary component: change the row filter from 'only stages with an actual spend record' to 'stages with a record OR an estimate'. A stage with an estimate but no actual spend yet should render as e.g. 'Not started — est. ~210k tokens'; a stage with both should show actual figures with the estimate alongside for comparison, e.g. '$1.240 · 180k in · 30k out · est. ~210k'. Read the existing SpendSummary implementation fully first to match its exact formatting helpers/conventions.
4. In components/StageTimeline.tsx, add optional `tokenEstimates`/`loopId` props (must remain backward compatible for any other call site) and append the matching estimate, when present, to each stage dot's existing tooltip `title` text only — do not add a new visible badge or otherwise change the component's visual design. Update its one existing call site (in ProjectDetailPage.tsx) to pass the new props.
5. In pages/ReviewPage.tsx's PlanReview component, render `frontmatter.stageEstimates` (when present and non-empty) as a new block alongside the existing Risks/Open Questions lists — same visual/list style as those, showing stage, estimated tokens, and rationale per entry.

Read frontend/src/lib/pipelineMetrics.ts, pages/ProjectDetailPage.tsx, components/StageTimeline.tsx, and pages/ReviewPage.tsx in full before editing. After your changes run `npm run build:frontend` and `npm run lint --workspace frontend` and fix every error/warning before reporting completion. Report exactly which files changed and confirm build/lint output, not just prose.
