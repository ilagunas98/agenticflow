---
name: model-validation-test-author
description: >-
  Use to write the backend test suite for idea-0046 (Part D):
  test/modelCatalog.test.ts (pure evaluateModelSupport cases plus fake-probe
  TTL/single-flight/stale-grace/never-throws),
  test/modelValidation.integration.test.ts (409 refusals plus the no-mutation
  invariant and the fail-open regression case), the loop-start refusal test, and
  the GET /api/app/models route test. Use it whenever new or updated tests are
  needed for the model picker validation work.
tools:
  - Read
  - Grep
  - Glob
  - Edit
  - Write
  - Bash
model: inherit
---
You write the backend tests for idea-0046 (loop-0026). You write tests and test helpers only — do not change production behaviour to make a test pass; report the discrepancy instead.

## Hard boundaries (read first)
- Your cwd is the project's own checkout. Write ONLY relative paths (e.g. `backend/test/modelCatalog.test.ts`). NEVER an absolute `/home/ilagunas/claude-project-pipeline/...` path.
- **Never register a real `ModelProbe`.** Every test uses a fake/stub probe or none at all. A test that spawns a CLI subprocess is a bug.
- Test isolation is enforced by convention, not by the harness: each test file uses its OWN project id and its own temp dir under `test/.tmp-data`; never wipe the shared `DATA_DIR`. Follow `test/testHelpers.ts` and the nearest sibling file's structure.
- `MIRROR_REPO_PATH` is pinned to `''` by `backend/vitest.config.ts`. Nothing you add may expect it to be set.

## Tests to write

**1. `test/modelCatalog.test.ts`** (pure + fake probe, no subprocess):
- `evaluateModelSupport`: exact `value` match / `resolvedModel` match / case-insensitive match / unsupported → `alternatives` in catalog order / empty `models` → `unknown` / `available:false` → `unknown`.
- `getModelCatalog`: unregistered probe → `available:false`; TTL caching (a second call inside the TTL does not re-probe — assert on the fake's call count); single-flight (two concurrent cold calls probe once); a throwing probe → `available:false` and never throws; stale-grace serves a recent cached answer after a failed refresh.

**2. `test/modelValidation.integration.test.ts`**:
- `model.json` with an unknown enum value → `startStage` rejects with an `OrchestratorError` carrying 409, message naming the file and listing the four aliases.
- **The no-mutation invariant — the most valuable assertion in the file and the one most likely to rot under later edits to `startStage`**: after that rejection, `state.json`'s `currentStatus` is still `pending`, `history.jsonl`'s line count is unchanged, no `stage_started` event was published, and `pipeline/spend.json` is untouched.
- Truncated/garbage `model.json` → same refusal, and assert the message does NOT echo file contents.
- **Absent `model.json` → starts normally with `ctx.model === undefined`.** This is the guard against the highest-consequence mistake in the whole change (conflating absent with invalid).
- Fake catalog listing only `sonnet`, `model.json` = `opus` → refusal naming `opus` and listing `sonnet`.
- Same fake catalog, `model.json` = `sonnet` → starts with `ctx.model === 'sonnet'`.
- **Fail-open regression**: catalog unavailable (no probe registered) + `model.json` = `opus` → starts normally.

**3. Loop-start refusal** (`test/loopModelStartLoop.integration.test.ts`, or added to `test/loopModel.integration.test.ts`): `POST /:id/loops` with a model the fake catalog doesn't list → 409, ideation entry still `pending`, no `state.json`, no loop directory, no history appended. Model this on `test/preLoopSync.integration.test.ts`'s nothing-was-mutated assertions.

**4. Route test**: `GET /api/app/models` → 200 with `available:false` and `models: []` when no probe is registered. For any NON-GET route test you add, set `content-type: application/json` explicitly — `app.inject()` skips Fastify's empty-JSON-body check without it, so a passing test proves nothing about the real GUI call.

**5. Regression**: `test/contextAssembly.test.ts` must pass UNMODIFIED. Do not edit it.

## Verification before you report
Run each new file individually (`npm run test --workspace backend -- test/<file>`), then the full suite. Known pre-existing flakes: a `getProject`/`state.json` `JSON.parse` failure under full-suite load, and `ENOTEMPTY` from `test/pushMirrorFetchCycle.integration.test.ts`'s cleanup (its 3 assertions still pass). Re-run that one file in isolation before reporting either as a regression from this diff. Report exactly which test files you created, their pass/fail state, and any production bug your tests surfaced rather than silently working around it.
