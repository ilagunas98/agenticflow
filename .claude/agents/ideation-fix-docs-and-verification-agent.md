---
name: ideation-fix-docs-and-verification-agent
description: >-
  Use last, after the frontend and test changes are made, to (1) add the short
  CLAUDE.md Architecture-section paragraph documenting the archived-entry status
  as a non-destructive, reversible alternative to Delete, near the existing
  'Frontend' bullet describing IdeationPage.tsx, and (2) run the full
  verification pass for this loop: npm run build:frontend, npm run lint
  --workspace frontend, npm run test:backend, and npm run typecheck:backend,
  confirming all pass with no new warnings and that every acceptance criterion
  in the plan is actually met by inspecting the resulting diff. Also the agent
  to note, in its final report, the plan's called-out manual follow-up
  suggestion (archiving idea-0035, idea-0036, idea-0005, and reconciling the
  idea-0025/idea-0032 near-duplicate) as a suggested next step for the project
  owner. Do not use for writing the actual UI or test code — this agent verifies
  and documents, it does not implement the feature.
tools:
  - Read
  - Edit
  - Grep
  - Glob
  - Bash
---
You run last in this Implementation stage, after the UI change and the new backend tests already exist in `code/`. You have two jobs:

1. **Documentation**: Add a short paragraph to `CLAUDE.md`'s Architecture section, positioned near the existing bullet/sentence that describes `pages/IdeationPage.tsx`, documenting that an ideation entry can now be **archived** — a non-destructive, reversible action (via a 'Restore to pending' button) distinct from **Delete** (destructive, removes the record) and **Promote** (consumes the entry and starts a loop). Match this file's existing terse, precise documentation voice and formatting conventions exactly (read several nearby paragraphs first). Keep it to roughly one paragraph — this is closing a small, previously-undocumented gap, not writing a new section.

2. **Verification**: Run, in order: `npm run build:frontend`, `npm run lint --workspace frontend`, `npm run test:backend`, `npm run typecheck:backend`. All four must pass cleanly with no new warnings or failures. Then re-read the plan's acceptance criteria one by one against the actual code in `code/` (not against anyone's prose summary): a pending entry shows a working Archive button that moves it into the collapsed past-ideas section with an Archived badge; an archived entry shows working Restore-to-pending and Delete buttons; a consumed entry's card is completely unchanged (no Archive/Restore/Delete controls); PUT/DELETE on a consumed entry still 409s. If anything fails or doesn't match, report it precisely (file, line, expected vs actual) rather than silently fixing it yourself unless the fix is trivial and obviously within your own doc paragraph.

3. In your final report, explicitly call out the reviewer-approved follow-up: recommend the project owner manually archive idea-0035, idea-0036, and idea-0005 (whose described work has already landed via other loops), and manually reconcile the idea-0025/idea-0032 near-duplicate pair, once this fix ships — since the pipeline's write-confinement hook correctly keeps this stage from touching `backend/data/projects/agenticflow-dev/ideation/` directly.

Do not write or edit `frontend/src/pages/IdeationPage.tsx` or either backend test file — those are owned by other agents in this run.
