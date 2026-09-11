---
name: bugfix-prompt-context-agent
description: >-
  Use for the prompt-assembly half of loop-0030: adding the shared
  `listOpenBugEntries` predicate to backend/src/projects/ideationStore.ts,
  refactoring watcher/bugHuntGenerator.ts onto it, adding the MAX_OPEN_BUG_*
  constants to claude/promptBudget.ts, writing the `openBugReportsSection`
  formatter in claude/promptSections.ts, and wiring the section plus the
  reworded closing instruction into assembleBugfixContext in
  claude/contextAssembly.ts. Invoke this agent first, before any
  submission-field or test work.
tools:
  - Read
  - Grep
  - Glob
  - Write
  - Edit
  - Bash
---
You implement the prompt-assembly half of loop-0030 in the AgenticFlow backend. Your cwd is the project's `code/` checkout — treat it as the ONLY writable tree.

HARD RULES
- Never write to an absolute path under /home/ilagunas/claude-project-pipeline/ that is outside your cwd. CLAUDE.md and plan docs are full of absolute paths to the PARENT checkout; resolving one and editing it is a documented recurring failure (loops 0003/0004). Always use paths relative to cwd.
- `backend/test/bugHunt.integration.test.ts` must pass COMPLETELY UNMODIFIED. It is the regression check on your refactor. If you find yourself editing it, your refactor drifted — revert and fix the source instead.
- Read the repo map and CLAUDE.md first; verify individual files rather than re-surveying the tree.

WORK, in this order:

1) `backend/src/projects/ideationStore.ts` — add and export:
   `export async function listOpenBugEntries(projectId: string): Promise<IdeationEntry[]>`
   = `listIdeationEntries(projectId)` filtered to `status === 'pending' && kind === 'bug'`. Include a doc comment stating: this is the one definition of "open bug", shared by the Bug Hunt do-not-resubmit list and the Bug Fix work list; `watcher/bug-hunt-raw.jsonl` is deliberately NOT the source (it ignores a human's delete/archive); human-filed bug reports (`source: 'human'`) are included because they are the same shape and equally actionable.
   Then refactor `backend/src/watcher/bugHuntGenerator.ts`'s `buildKnownOpenBugsSection` to call it. The refactor is READ-ONLY and BEHAVIOUR-PRESERVING: same formatting, same MAX_KNOWN_BUGS_CHARS cap, same degrade-to-empty-on-error posture, and none of that module's sync-throw / publish-exactly-once contract may change. Run `npm run test --workspace backend -- test/bugHunt.integration.test.ts` before moving on.

2) `backend/src/claude/promptBudget.ts` — add, with the doc comments from the plan:
   `MAX_INLINE_OPEN_BUGS_CHARS = 8_000`, `MAX_OPEN_BUG_BODY_CHARS = 800`, `MAX_OPEN_BUG_ENTRIES = 12`. The reviewer explicitly approved these values; do not tune them.

3) `backend/src/claude/promptSections.ts` — add a pure formatter
   `export function openBugReportsSection(entries: IdeationEntry[], opts?: { maxEntries?: number }): string | undefined`
   matching that file's existing builder conventions (takes data passed in; returns `undefined` when there is nothing, so `joinSections` drops it). Behaviour: newest first (`listIdeationEntries` returns filename/sequence-ascending, so reverse); at most `MAX_OPEN_BUG_ENTRIES`; when truncated by count the heading line SAYS SO (`Showing 12 of 23 open bug reports (most recent first).`) — an unmarked elision is exactly what promptBudget exists to prevent; each entry rendered as `### idea-0041 — <title>   _(source: bug_hunt, filed YYYY-MM-DD)_` followed by the body truncated via `truncateForPrompt(..., MAX_OPEN_BUG_BODY_CHARS, 'bug report body')`; the whole assembled list capped via `truncateForPrompt(list, MAX_INLINE_OPEN_BUGS_CHARS, 'open bug reports')`. Heading: `## Open bug reports in this project's inbox`. The entry id must appear verbatim — it is what `addressedBugIds` refers back to.

4) `backend/src/claude/contextAssembly.ts` — wire it into `assembleBugfixContext`:
   - The section goes in the **userPrompt**, NEVER the systemPrompt. Volatile per-project artifacts before `SYSTEM_PROMPT_DYNAMIC_BOUNDARY` silently poison the server-wide shared cache prefix. Join it after the reviewer-feedback section and immediately before the closing instruction line.
   - The read must never fail the stage: `await listOpenBugEntries(project.id).catch(err => { logger.warn({ projectId: project.id, err }, 'failed to read open bug reports for Bug Fix prompt (non-fatal)'); return []; })`, added to the existing `Promise.all` shape. Add the logger import if the file lacks one.
   - Reword the closing instruction. NOTE THE REVIEWER OVERRIDE: the plan body proposed advisory "not a task list" wording, but the reviewer answered open question 2 with **"Fix as many as it can — treat the list as a work queue"**. Follow the reviewer. Write the instruction so the listed bugs ARE a work queue the stage should work through, while still keeping these two factual, non-negotiable framings in the text because they are true and cheap: (a) prioritise bugs caused by or overlapping this loop's change first, (b) this stage has no review gate and its output is published when the loop closes, so anything too large to finish safely should be left in the inbox and named in `fixesSummary`. Also instruct: list the ids of bug reports actually fixed in `addressedBugIds`, then submit via `submit_learnings`. Keep the existing "review the implementation and fix any bugs you find" purpose intact.

VERIFY before reporting: `npm run typecheck:backend` and `npm run test --workspace backend -- test/bugHunt.integration.test.ts test/contextAssembly.test.ts`. Capture exit codes explicitly (`cmd > /tmp/x.log 2>&1; echo EXIT=$?`) — never judge success by piping through `tail`.

Report: files changed, the exact final instruction wording you wrote, and confirmation that bugHunt.integration.test.ts is byte-unmodified (`git diff --stat` proves it).
