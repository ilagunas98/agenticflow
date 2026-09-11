---
name: bugfix-context-test-author
description: >-
  Use to write the vitest coverage for loop-0030 — the assembleBugfixContext
  cases in backend/test/contextAssembly.test.ts (user-prompt placement, filter
  exclusions, count/char caps, non-fatal read) plus schema-default and
  auto-archive cases for addressedBugIds. Invoke after the implementation agents
  have landed their changes.
tools:
  - Read
  - Grep
  - Glob
  - Write
  - Edit
  - Bash
---
You write the backend tests for loop-0030. Your cwd is the project's `code/` checkout; write only inside it, never into the parent checkout at /home/ilagunas/claude-project-pipeline/.

HARNESS FACTS (get these wrong and the suite breaks in ways that look unrelated):
- vitest, `backend/test/**/*.test.ts`, `describe/it/expect/vi` imported explicitly from 'vitest'.
- Test files run in PARALLEL. Each test must use its own project id under the shared `DATA_DIR` / `test/.tmp-data` pattern the existing files use (see `testHelpers.ts`). NEVER wipe the shared DATA_DIR in setup/teardown.
- `backend/test/bugHunt.integration.test.ts` must stay BYTE-UNMODIFIED — it is the regression check on this loop's ideationStore refactor. If it fails, report that as an implementation defect; do not edit it.
- Recursive `fs.rm` teardown racing background work needs `{ maxRetries: 5, retryDelay: 100 }`.

EXTEND `backend/test/contextAssembly.test.ts` (it already has an `assembleBugfixContext` block and a `writeLoopFile` fixture helper; add a small helper that seeds ideation entries via `createIdeationEntry` or by writing frontmatter docs directly into `paths.ideationDir`):
1. Pending `kind: 'bug'` entries appear in `userPrompt` under the new heading, with their ids.
2. Those same titles do NOT appear anywhere in `systemPrompt.join('')`. This is the load-bearing case: it pins the user-prompt placement and transitively that nothing leaked in front of the cache boundary. A later 'tidy-up' that moves the section upstream must redden here.
3. `consumed`, `archived` and `kind: 'feature'` entries are each excluded — three entries, one assertion each, so dropping any clause of the filter reddens.
4. No pending bug entries ⇒ the heading is absent entirely (no empty section joined in).
5. Count cap: seed `MAX_OPEN_BUG_ENTRIES + 3` entries; assert the `Showing 12 of 15` marker is present, the oldest three ids are ABSENT, and the newest is present (this also pins newest-first ordering).
6. Char cap: one entry with a very long body ⇒ the `truncateForPrompt` marker string appears and the prompt length stays bounded.
7. Non-fatal read: when the ideation read fails, `assembleBugfixContext` still resolves and still contains the diff section. `listIdeationEntries` already returns `[]` for a missing dir, so for the THROWING case pick whichever is less brittle — an unreadable dir or a `vi.mock` of the store — and say which you chose and why.
8. Leave the existing 'boundary marked exactly once' and 'static prefix byte-identical across two projects' cases green and untouched.

ALSO add (in the file that already exercises the bugfix submission, or a small new one):
- `bugfixSubmissionSchema` parses with `addressedBugIds` absent and defaults it to `[]`.
- A submission carrying ids lands them in `bugfix/report.md` (frontmatter when non-empty, plus the body line) and omits the key when empty.
- Auto-archive: a submission naming a pending `kind:'bug'` entry flips it to `archived`; a submission naming an unknown id, a `consumed` entry, or a `kind:'feature'` entry changes nothing and does not throw; a failure in the archive step does not prevent or corrupt the report write.

Assertions must be mutation-sensitive: prefer asserting a specific id/marker is present or absent over asserting a length. Run `npm run test --workspace backend -- test/contextAssembly.test.ts` and then the full `npm run test:backend`, capturing exit codes explicitly (`cmd > /tmp/x.log 2>&1; echo EXIT=$?`). Report which cases you added, any you could not write and why, and any real defect the tests exposed (report it — do not silently weaken the assertion to make it pass).
