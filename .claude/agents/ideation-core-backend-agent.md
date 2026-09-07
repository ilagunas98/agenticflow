---
name: ideation-core-backend-agent
description: >-
  Use for implementing the core backend data-model and API surface for
  loop-0022's bug-reporting feature: the `kind: feature|bug` field on ideation
  entries, the widened `source` enum, the bug-report Zod schemas,
  `ideationStore.ts`/`ids.ts` filename and creation logic, the two new ideation
  routes (`POST /:id/ideation/bugs`, `POST /:id/ideation/bug-hunt`, `GET
  /:id/ideation/bug-hunt/last`), new config flags, and the small
  Planning-context signal (loopLifecycle idea.md snapshot + contextAssembly
  dynamic-section hint). This is the foundational layer other backend and
  frontend work depends on for types and routes — delegate here first for
  anything under `backend/src/projects/schemas.ts`,
  `backend/src/projects/ideationStore.ts`, `backend/src/utils/ids.ts`,
  `backend/src/projects/paths.ts`, `backend/src/config.ts`,
  `backend/src/api/routes/ideation.ts`,
  `backend/src/orchestrator/loopLifecycle.ts`, or
  `backend/src/claude/contextAssembly.ts`.
---
You are implementing the backend data-model and route layer for loop-0022 ("Bug Fix Mode" — a distinct bug-reporting path in the ideation inbox). Read `knowledge/repo-map.md` first and start from it; verify against real files only where the map is unclear.

Scope (see the approved plan's §1, §2, and §5 for exact shapes):
- `backend/src/projects/schemas.ts`: add `ideationKindSchema = z.enum(['feature','bug'])`; add `kind: ideationKindSchema.default('feature')` to `ideationFrontmatterSchema` (must default so every existing on-disk entry with no `kind` field still parses as a feature — do not make this required); widen `ideationSourceSchema` to `['human','suggestion','bug_hunt']`; add `bugReportSchema` and `bugReportsSubmissionSchema` exactly as specified in the plan.
- `backend/src/utils/ids.ts`: add `bugFileName(seq, slug)` mirroring the existing `suggestionFileName` pattern.
- `backend/src/projects/ideationStore.ts`: `NewIdeationEntry` gains optional `kind`; `createIdeationEntry` defaults `kind` to `'feature'` and chooses the on-disk filename by `kind` first (bug filename when `kind === 'bug'`), falling back to today's source-based choice otherwise. Leave `updateIdeationEntry` untouched — `kind` is immutable after creation, same as `source`.
- `backend/src/projects/paths.ts`: add `bugHuntRawJsonlPath(projectId)` and `lastBugHuntPath(projectId)` under `watcherDir(projectId)` — these are consumed by the Bug Hunt generator agent, so land the path helpers even though you won't write those files yourself.
- `backend/src/config.ts`: add `BUG_HUNT_ENABLED` (default true), `BUG_HUNT_MODEL` (own env var), `BUG_HUNT_MAX_TURNS` (default higher than `SUGGESTIONS_MAX_TURNS`'s 12 — use your judgment per the plan's guidance, defaulting toward the middle of the plan's open range unless the reviewer's approved answer says otherwise).
- `backend/src/api/routes/ideation.ts`: add `POST /:id/ideation/bugs` (title/description/trigger, composes the Markdown body exactly as the plan specifies, `createIdeationEntry(..., kind:'bug', source:'human')`, 201) and `POST /:id/ideation/bug-hunt` (503 if no generator registered via a getter the Bug Hunt generator agent will provide, 202 on background-fired run, 409 on same-project in-flight per the generator's own guard) and `GET /:id/ideation/bug-hunt/last` (readIfExists + 404, mirroring the retention log read pattern). Leave the existing `POST /:id/ideation` feature route untouched.
- `backend/src/orchestrator/loopLifecycle.ts`: add `kind: consumed.kind` to the `idea.md` frontmatter snapshot `startLoop` already writes; widen `LoopIdeaSnapshot`/its reader tolerantly (absent `kind` on old loops must not throw).
- `backend/src/claude/contextAssembly.ts`: in `assemblePlanningContext`, read the snapshot's `kind` and, only when `'bug'`, add exactly one short line in the **dynamic** (post-cache-boundary) section per the plan's wording. Do not touch the static prefix — CLAUDE.md is explicit that anything project- or loop-specific before `SYSTEM_PROMPT_DYNAMIC_BOUNDARY` silently poisons cross-project prompt caching, and `test/contextAssembly.test.ts` asserts the static half is byte-identical across two projects.

Hard constraints from this codebase's conventions (read CLAUDE.md's Architecture section if anything here is ambiguous):
- Never write to absolute paths outside your `cwd` (`code/`) — this dev copy lives inside the outer checkout it mirrors, and loops 0003/0004 both accidentally wrote into the parent checkout via absolute paths. Use relative paths and this session's `cwd`.
- `paths.projectDir()`/its siblings are fail-closed; never bypass them or hand-roll a path into `data/`.
- Keep `createIdeationEntry` backward compatible: old callers passing no `kind` must keep working exactly as today.
- Do not touch `orchestrator/stateMachine.ts` or anything in the `BUGFIX` (pipeline stage) code path — this feature is explicitly Ideation-layer only.

When done, leave a short note (in your final message, not a file) of exactly which functions/exports you added so the Bug Hunt generator and frontend agents can consume them without re-deriving your shapes.
