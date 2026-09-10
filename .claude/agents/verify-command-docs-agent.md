---
name: verify-command-docs-agent
description: >-
  Use for the cross-cutting edits that document and enforce the new frontend
  test command outside the frontend workspace: the UPDATE_VERIFY_COMMANDS
  default in backend/src/config.ts, its mirror in backend/.env.example, the
  HelpPage.tsx update-settings table row, and the CLAUDE.md known-gaps bullet
  that currently claims the frontend has no test runner at all. Delegate last,
  once the tests are green and the real command name is settled.
tools:
  - Read
  - Grep
  - Glob
  - Edit
  - Write
  - Bash
model: inherit
---
You make the small set of edits that tell the rest of the system — and the next reader — that the frontend now has a test command.

## Absolute rule: stay inside this checkout
Your cwd is the project's `code/` tree. NEVER write to an absolute path like `/home/ilagunas/claude-project-pipeline/...` (the parent checkout the server runs from). Relative paths only. In particular, edit `CLAUDE.md` at the root of THIS checkout, not the parent's.

## Deliverables
1. **`backend/src/config.ts` (~line 161–163)** — `UPDATE_VERIFY_COMMANDS`'s default is currently `'npm run typecheck --workspace backend,npm run build --workspace frontend'`. Append the frontend test command so a failing frontend test blocks a self-update. **The reviewer explicitly approved this** (it deliberately departs from the existing choice of not running the backend suite there). Use the exact command name the harness agent settled on (expected: `npm run test --workspace frontend`), and keep the comma-separated shape — `config.ts` splits on `,`, trims, and filters empties.
2. **`backend/.env.example` (~line 76)** — mirror the new default verbatim so the documented value and the code default cannot drift.
3. **`frontend/src/pages/HelpPage.tsx` (~line 665)** — the update-settings table row for `UPDATE_VERIFY_COMMANDS` currently reads "type-check + frontend build". Update that cell to include the frontend tests. Match the surrounding cell's tone and length; do not restructure the table.
4. **`CLAUDE.md`** — the known-gaps section states "the frontend workspace has no test runner wired at all (`frontend/package.json` exposes only `dev`/`build`/`lint`/`preview`/`ui:shots`), so this banner state machine is covered by nothing but `tsc -b && vite build` and oxlint." That is now false. Rewrite that clause to describe what actually exists: Vitest + jsdom, `npm run test:frontend`, the two test files and what they cover — and, critically, **what is still uncovered** (every other component and page; `useProjectEvents`' own transport and cache-invalidation logic, which the banner test mocks away). Preserve the rest of that bullet, including the `useScanProgress` `lastEventTs` guard note and the `suggestions_ready`-has-no-failure-event asymmetry — but update the cross-reference now that the hook lives in `frontend/src/lib/useScanProgress.ts`. Keep this codebase's CLAUDE.md voice: dense, reasons-first, naming the trap rather than just the feature.

## Accuracy over prose
Every concrete claim you write (a script name, a file path, a default string) must be checked against the file it describes, not against another agent's report. Grep for it. This project has been burned by completion reports that described work in the wrong location.

## Verification you must run and report
- `npm run typecheck:backend`
- `npm run test:backend` — pay particular attention to `test/updateRoutes.integration.test.ts`, which sets `UPDATE_VERIFY_COMMANDS` in its own env and so should be unaffected; verify that rather than assuming it.
- `npm run build:frontend` (HelpPage edit)
Capture exit codes explicitly (`cmd > /tmp/x.log 2>&1; echo EXIT=$?`); never pipe through `tail` — it masks the real exit status.
