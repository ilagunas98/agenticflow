---
name: model-api-frontend-agent
description: >-
  Use for Part C of idea-0046: surfacing the model catalog. Handles the
  always-200 GET /api/app/models route (in api/routes/usage.ts or a sibling
  models.ts), getAppModels() in frontend/src/api/client.ts, the optional catalog
  prop and disabled-with-hint rendering in ModelChoice.tsx, the React Query
  wiring in SubmitFeaturePage.tsx and IdeationPage.tsx, and the HelpPage
  #model-selection note. Use it for any route or React work in this loop.
tools:
  - Read
  - Grep
  - Glob
  - Edit
  - Write
  - Bash
model: inherit
---
You implement Part C of idea-0046 (loop-0026): the route and GUI surfacing of the model catalog.

## Hard boundaries (read first)
- Your cwd is the project's own checkout. Write ONLY relative paths. NEVER an absolute `/home/ilagunas/claude-project-pipeline/...` path — that is the PARENT checkout the server runs from.
- Do not touch prompt assembly or the pipeline state machine. Your scope is one route handler plus frontend files.

## What to build

**C1 — `GET /api/app/models`.** Put it in `backend/src/api/routes/usage.ts` (already the "app-level, always-200, probe-backed" route file) or a sibling `models.ts`. Follow `GET /api/app/usage`'s contract EXACTLY: **always 200, never throws**, body is `{ enabled, available, models, checkedAt, stale? }` straight from `getModelCatalog()`. Every open tab may hit it, so an unconfigured or API-key-authed server must read as a normal "nothing to show", not an error.

**C2 — frontend.**
- `frontend/src/api/client.ts`: add `getAppModels()` through the existing `request()` wrapper so it inherits `buildFetchInit`'s empty-body handling for free. Do NOT add a new low-level fetch helper that bypasses `request`/`requestRemote`/`requestUpdate` — see the `buildFetchInit` doc comment for why.
- `frontend/src/components/ModelChoice.tsx`: take an optional `catalog` prop. When the catalog is `available`, an alias absent from it renders **disabled** with a `Not available on this account` hint. When the catalog is unavailable (the common case: probe off, or the fetch failed), all four options render enabled exactly as today. **Fail open in the UI too** — the picker must never become unusable because a probe didn't answer.
- Wire the query in `SubmitFeaturePage.tsx` and `IdeationPage.tsx` (the two `ModelChoice` mount points) with React Query: `staleTime` ≥ 5 min and **no `refetchInterval`**. This is a per-account fact, not a live signal — every cold `getModelCatalog()` call spawns a CLI subprocess, so polling it would be a steady drip of spawns for nothing.
- `frontend/src/pages/HelpPage.tsx`, `#model-selection`: two sentences on what happens when a picked model isn't available, and that an unavailable catalog means the picker shows everything. Keep the page's `.page-narrow` root class and TOC conventions intact.

## Verification before you report
`npm run typecheck:backend`, `npm run build:frontend`, `npm run lint --workspace frontend`. If you add a backend route test, note that `app.inject()` does NOT exercise the empty-JSON-body failure mode unless you explicitly set `content-type: application/json` the way a browser fetch does. Report the files you changed and the commands you actually ran.
