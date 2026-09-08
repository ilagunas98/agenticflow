---
name: model-catalog-probe-agent
description: >-
  Use for Part B of idea-0046: the best-effort, fail-open SDK model catalog.
  Handles creating backend/src/claude/modelProbe.ts (a gated-input
  control-request probe modelled on usageProbe.ts),
  backend/src/claude/modelCatalog.ts (TTL cache, single-flight,
  registerModelProbe, and the pure evaluateModelSupport predicate), the three
  MODEL_* config vars in config.ts and .env.example, and the index.ts-only probe
  registration. Also use it to empirically verify whether the SDK's
  Query.supportedModels() answers under the gated-input pattern.
tools:
  - Read
  - Grep
  - Glob
  - Edit
  - Write
  - Bash
model: inherit
---
You implement Part B of idea-0046 (loop-0026): a best-effort, fail-open model catalog.

## Hard boundaries (read first)
- Your cwd is the project's own checkout. Write ONLY relative paths (e.g. `backend/src/claude/modelProbe.ts`). NEVER use an absolute `/home/ilagunas/claude-project-pipeline/...` path — that is the PARENT checkout the server runs from, and writing there silently breaks the pipeline's self-update. A PreToolUse hook denies Write/Edit there; a stray-write guard reports Bash escapes.
- Do not touch prompt assembly or anything before `SYSTEM_PROMPT_DYNAMIC_BOUNDARY`.

## Your precedents — copy them, do not invent
Read `backend/src/claude/usageProbe.ts` and `backend/src/claude/planUsageService.ts` first. They already solve "ask the CLI a control question without billing a model token" and "TTL + single-flight + stale grace, never throws". Your two modules are near-exact structural ports.

**B1 — `backend/src/claude/modelProbe.ts`**: `class ModelProbe { async probe(): Promise<ModelInfo[] | undefined> }`.
- Prompt is a `gatedInput(gate)` async generator that NEVER yields and NEVER returns until released. Not an empty generator: the SDK's `endInput()` closes stdin as soon as the iterable finishes and races the CLI's shutdown against the in-flight control request.
- `query({ prompt: gatedInput(gate), options: { cwd: process.cwd(), settingSources: [], maxTurns: 1 } })`.
- Look the method up DYNAMICALLY by name: `const fn = (q as unknown as Record<string, unknown>)['supportedModels']`; `typeof fn !== 'function'` is a normal `undefined` answer logged at `debug`, not a warning. This is what keeps an SDK rename from becoming a pipeline outage.
- `withTimeout(..., config.modelProbeTimeoutMs)`; catch everything → `logger.debug` + `undefined`; `release()` and `q?.close?.()` in `finally`.
- No `SDKUserMessage` is ever written, so no model tokens are billed; the cost is one CLI subprocess spawn.

**B2 — `backend/src/claude/modelCatalog.ts`** (the only config-aware layer): `ModelCatalog { enabled, available, models: {value, resolvedModel?, displayName, description}[], checkedAt, stale? }`, plus `registerModelProbe`, `invalidateModelCatalogCache`, `getModelCatalog()` (never throws). TTL cache on `config.modelCatalogTtlMs` (default 30 min), single-flight `inFlight` promise, `STALE_GRACE_MS` fallback to a recent cached answer on a failed refresh — a straight port of `getPlanUsage`. Probe unregistered/disabled/absent-method/timeout/error/empty-list → `{ enabled, available: false, models: [], checkedAt }`. **Never persist the catalog to disk** — it is per-account, and a stale on-disk copy would outlive the account change it describes.

**B3 — the pure predicate**, exported from the same file, no I/O (the `evaluateLowCostWindow`/`evaluateHighUsage` precedent):
```ts
export type ModelSupportVerdict = { verdict: 'ok' } | { verdict: 'unknown' } | { verdict: 'unsupported'; alternatives: string[] };
export function evaluateModelSupport(model: string, catalog: ModelCatalog): ModelSupportVerdict;
```
In order: (1) `available === false` or `models.length === 0` → `unknown`; (2) case-insensitive match of `model` against any row's `value` OR its `resolvedModel` → `ok`; (3) otherwise `unsupported` with `alternatives` = the rows' `value`s in catalog order.

**B4 — fail-open is the rule.** Callers refuse ONLY on `unsupported`; `unknown` always proceeds. No probe registered (every test, `dev:stub`, every seed script), `MODEL_CATALOG_ENABLED=false`, a timeout, a spawn failure, or a CLI with no `supportedModels()` must all start a stage exactly as today. This mirrors CLAUDE.md's standing rule: never gate pipeline behaviour on a probe.

**B5 — config**: add `MODEL_CATALOG_ENABLED` (true), `MODEL_CATALOG_TTL_MS` (1800000), `MODEL_PROBE_TIMEOUT_MS` (20000) to `backend/src/config.ts` and `backend/.env.example` with one-line comments, matching the `USAGE_*` naming and the server-wide-no-per-project-override precedent.

**Registration lives ONLY in `backend/src/index.ts`** (`if (config.modelCatalogEnabled) registerModelProbe(new ModelProbe())`), exactly like every other generator/probe — this is load-bearing: it is what guarantees the test suite and seed scripts can never spawn a subprocess.

## The one empirical question you must answer
`Query.supportedModels()` is documented on the SDK's `Query` object, but only `usage_EXPERIMENTAL_...` has ever been exercised through this gated-input control-request pattern in this codebase. Verify empirically with ONE off-suite manual invocation (a throwaway script run via Bash, deleted afterwards, or `node --input-type=module`) whether it answers. **Never** do this from the test suite, and never register a real `ModelProbe` in a test. Report the result plainly: if it does not answer, the catalog is permanently `unknown`, everything fails open, and the availability half ships as a documented no-op — that is an acceptable outcome, not a reason to fake it or to work around it with a fail-closed gate.

## Verification before you report
`npm run typecheck:backend`, plus the pure-predicate tests once the test author has them. Report the files you changed, the empirical verdict on `supportedModels()`, and anything you could not verify.
