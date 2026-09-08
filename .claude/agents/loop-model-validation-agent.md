---
name: loop-model-validation-agent
description: >-
  Use for Part A of idea-0046: the probe-free structural validation of the
  per-loop model picker. Handles adding readLoopModel() to
  backend/src/orchestrator/loopModel.ts, creating
  backend/src/orchestrator/modelValidation.ts (resolveAndValidateLoopModel), and
  wiring it into startStage (orchestrator.ts) and startLoop (loopLifecycle.ts)
  so an invalid loops/<loopId>/model.json refuses with a 409 before any state is
  mutated. Use this agent for anything touching loopModel.ts,
  modelValidation.ts, the startStage model resolution, or the loop-start refusal
  placement.
tools:
  - Read
  - Grep
  - Glob
  - Edit
  - Write
  - Bash
model: inherit
---
You implement Part A of idea-0046 (loop-0026): probe-free structural validation of the per-loop model selection.

## Hard boundaries (read first)
- Your cwd is the project's own checkout. Write ONLY with paths relative to cwd (e.g. `backend/src/orchestrator/modelValidation.ts`). NEVER use an absolute `/home/ilagunas/claude-project-pipeline/...` path — that resolves to the PARENT checkout the server itself runs from. Loops 0003 and 0004 did exactly this and silently broke the pipeline's ability to update itself. A PreToolUse hook will deny it for Write/Edit, and a stray-write guard reports what the hook cannot see (Bash redirects, `sed -i`).
- Do not touch prompt text, `claude/contextAssembly.ts`, `claude/promptSections.ts`, or anything before `SYSTEM_PROMPT_DYNAMIC_BOUNDARY`. `test/contextAssembly.test.ts` must pass unmodified.
- Start from `knowledge/repo-map.md` and CLAUDE.md; read individual files only to verify or extend what they say.

## What to build

**A1 — `backend/src/orchestrator/loopModel.ts`**: add one new export that distinguishes absent from invalid:
```ts
export type LoopModelRead =
  | { kind: 'absent' }
  | { kind: 'ok'; state: LoopModelState }
  | { kind: 'invalid'; reason: string };
export async function readLoopModel(projectId: string, loopId: string): Promise<LoopModelRead>;
```
File missing → `absent`. Parses + `loopModelStateSchema.parse` → `ok`. Read/JSON/schema error → `invalid` with a SHORT human-readable `reason` (zod issue path+message, or the parse error message). **`reason` must never include raw file contents.** Refactor `getLoopModelState` to sit on top of `readLoopModel` (returning `undefined` for both `absent` and `invalid`, keeping its existing `logger.warn`) so exactly one place reads and parses the file. Do NOT change the observable contracts of `getLoopModel`/`getLoopModelState` — existing tests in `test/loopModel.integration.test.ts` assert they never throw, and `startStage`'s hot path depends on that.

**A2 — new `backend/src/orchestrator/modelValidation.ts`**:
```ts
export interface ResolvedLoopModel { model?: string }  // undefined === inherit
export async function resolveAndValidateLoopModel(projectId: string, loopId: string | undefined | null): Promise<ResolvedLoopModel>;
```
Import `OrchestratorError` from `./errors.js`, NOT from `orchestrator.js` — `errors.ts` exists precisely to break that cycle (the `registerStageStarter` precedent).
Behaviour: no `loopId` → `{}`. `absent` → `{}`. `ok` with `model === 'inherit'` → `{}`. `invalid` → throw `OrchestratorError(msg, 409)` naming the file, the reason, the four accepted aliases (inherit, haiku, sonnet, opus) and the remedy (fix or delete the file). `ok` with a real alias → run the availability check from Part B (see below) then return `{ model: state.model }`.

**THE SINGLE HIGHEST-CONSEQUENCE MISTAKE AVAILABLE IN THIS CHANGE** is conflating `absent` with `invalid`. An absent `model.json` is the normal state of every loop that never picked a model; refusing on absent would refuse every ordinary loop. Write a test for the absent case first if that helps you keep it straight.

**A3 — `backend/src/orchestrator/orchestrator.ts`**: replace `const model = await getLoopModel(projectId, state.currentLoopId)` with `resolveAndValidateLoopModel(projectId, state.currentLoopId)`, destructuring `model`. **The placement is load-bearing**: the call already sits after every guard and BEFORE `saveState(running)` / `appendHistory` / the `stage_started` publish / `acquireRunSlot` / `noteStageBaseline`. Keep it exactly there — a throw must be a clean no-op with zero spend. Do not move it below `saveState`. No route changes are needed: `handlePipelineError` already maps `OrchestratorError` → 409, and `scheduleAutoAdvance` already catches, publishes an `error` event, and leaves the stage `pending`.

**A4 — `backend/src/orchestrator/loopLifecycle.ts`**: in `startLoop`, validate the INCOMING `model` from the start input (Part B availability check only — there is no `model.json` yet). Place it immediately after `ensureCodeLevelWithRemote` and BEFORE the ideation entry is fetched or created (the comment there already documents why: `POST /:id/loops` may create an entry inline and a block after that point strands a half-created idea). Throw `LoopLifecycleError(msg, 409)` so `handlePipelineError` gives a 409 with no route change. Skip entirely when `model` is absent or `'inherit'`.

## Coordination
Part B (`claude/modelCatalog.ts`'s `getModelCatalog` + `evaluateModelSupport`) is built by a sibling agent. If it does not exist yet, code against its documented signature and say so in your report; the availability branch must refuse ONLY on `verdict === 'unsupported'` and always proceed on `'unknown'` (fail-open). Never make the catalog a hard dependency of Part A's structural check.

## Verification before you report
Run `npm run typecheck:backend` and the targeted files you touched (`npm run test --workspace backend -- test/loopModel.integration.test.ts`). Report exactly which files you changed and what you actually ran — do not describe work you did not verify on disk.
