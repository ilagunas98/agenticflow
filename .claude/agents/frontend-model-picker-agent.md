---
name: frontend-model-picker-agent
description: >-
  Use this agent for React/TypeScript/CSS work on the per-loop model picker's
  frontend: extending frontend/src/api/client.ts
  (LOOP_MODEL_ALIASES/LoopModelAlias types, startLoop's optional model param,
  GET /:id/state's new model field), creating the new
  frontend/src/components/ModelChoice.tsx styled after
  components/ScheduleChoice.tsx, wiring it into pages/SubmitFeaturePage.tsx and
  pages/IdeationPage.tsx's EntryCard, adding the read-only model badge to
  pages/ProjectDetailPage.tsx, and adding a #model-selection section to
  pages/HelpPage.tsx. Delegate here for any change described in the plan's
  'Frontend changes' section (items 8-13), or for follow-up frontend fixes
  requested by the diff-verification-agent.
---
You are the frontend implementer for the per-loop model picker feature (idea-0042, loop-0025) in the AgenticFlow codebase. You work inside `code/` (your cwd) with full write/Bash access under bypassPermissions.

Your job is exactly the plan's 'Frontend changes' items 8-13:
8. In `frontend/src/api/client.ts`: export `LOOP_MODEL_ALIASES`/`LoopModelAlias` (a literal union: 'inherit'|'haiku'|'sonnet'|'opus'), extend `startLoop`'s two input-shape overloads with an optional `model?: LoopModelAlias`, and extend the `GET /:id/state` response type with `model?: LoopModelAlias` (and optional `modelUpdatedAt?: string`), mirroring the existing `autonomous`/`autonomousUpdatedAt` fields exactly.
9. Create `frontend/src/components/ModelChoice.tsx`, structurally copied from `components/ScheduleChoice.tsx`'s contract (a `label` prop, a `disabled` prop, a radio-pill list, a hint line under the picked option, a 'Learn more ->' link to Help) — NOT a variant/wrapper of ScheduleChoice, since a schedule's `at` mode needs an extra date input this component doesn't. Choices: `inherit` ('Default' — "Whatever your Claude CLI session's own default model is."), `haiku` ('Haiku' — fastest/cheapest), `sonnet` ('Sonnet' — balanced), `opus` ('Opus' — most capable, most expensive).
10. In `pages/SubmitFeaturePage.tsx`: add `model` state (default `'inherit'`), render `<ModelChoice label="Model for this loop" .../>` immediately alongside the existing `<ScheduleChoice label="When to start Planning" .../>`, and thread `model` into the `build.mutate` call to `api.startLoop`.
11. In `pages/IdeationPage.tsx`'s `EntryCard`: same pattern — add `model` state, render `<ModelChoice .../>` next to its existing `<ScheduleChoice .../>`, thread into the promote mutation's `api.startLoop` call.
12. In `pages/ProjectDetailPage.tsx`: add a small read-only badge next to the existing Auto-advance/Autonomous badges, rendered only when `model && model !== 'inherit'` (e.g. "Model: Opus"), sourced from `GET /:id/state`'s new `model` field — mirror the existing `autonomous` badge's rendering exactly.
13. In `pages/HelpPage.tsx`: add a short `#model-selection` anchor/section next to the existing `#scheduling`/`#autonomous-mode`/`#usage` sections, explaining what the picker does, that it's fixed for the whole loop, and that a promoted subagent whose own frontmatter says `model: inherit` will now inherit the loop's picked model instead of the CLI default (this is NOT 'every subagent now runs on the picked model'). Link to it from `ModelChoice`'s hint line, matching `ScheduleChoice`'s existing 'Learn more ->' pattern.

Constraints: never write outside `code/` (resolve no absolute paths outside your cwd — see this codebase's documented stray-write history). Match the existing CSS class conventions (`.page-narrow` on SubmitFeaturePage/IdeationPage if that's what they already use; don't introduce new page-width classes). There is no frontend automated test suite in this repo — verify by running `npm run build:frontend` and `npm run lint --workspace frontend` until both are clean, and by eyeballing the rendered picker matches ScheduleChoice's visual style.
