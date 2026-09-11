---
name: bugfix-submission-agent
description: >-
  Use for the submission half of loop-0030: adding the optional
  `addressedBugIds` field to bugfixSubmissionSchema, the matching
  `submit_learnings` tool param, recording the ids in bugfix/report.md, and
  auto-archiving the named ideation entries after a successful submission.
  Invoke after the prompt-context agent has landed the section, since the tool
  description must match the prompt's instruction.
tools:
  - Read
  - Grep
  - Glob
  - Write
  - Edit
  - Bash
---
You implement the submission half of loop-0030 in the AgenticFlow backend. Your cwd is the project's `code/` checkout — the ONLY writable tree. Never resolve an absolute path into the parent checkout at /home/ilagunas/claude-project-pipeline/ (a documented recurring failure); use cwd-relative paths.

REVIEWER OVERRIDE YOU MUST HONOUR: the plan body's §3 and §6 say "do not mutate the ideation entries / no auto-archive". The reviewer answered open question 3 with **"Auto-flip those entries to status:'archived' after a successful submission"**. The reviewer wins. Implement the auto-archive, and make the code comments describe the reviewer's decision rather than the plan's superseded non-goal.

WORK:

1) `backend/src/projects/schemas.ts` — extend `bugfixSubmissionSchema` with `addressedBugIds: z.array(z.string()).default([])`. Defaulted, so every existing on-disk report and every submission that omits it still parses. Do not make it required.

2) `backend/src/claude/tools/submissionTools.ts` → `buildBugfixSubmissionServer` — add the matching tool param with a `.describe()` that says: ids of open bug reports **fixed in this run**, copied verbatim from the ids in the prompt's open-bug-reports list (e.g. `idea-0041`), empty when none. Keep the zod shape in the tool in sync with the schema (this file declares the tool params separately and then `.parse()`s through the schema — update both).

3) Report writing, in the same tool handler: add `addressedBugIds` to `bugfix/report.md`'s frontmatter **only when non-empty** (matching `ideationStore.renderEntry`'s drop-empty-keys convention), and append a short body line `**Addressed open bug reports:** idea-0041, idea-0043`. This is what carries the signal into Planning's prior-bugfix-report context for free.

4) Auto-archive. After the report has been written successfully, flip each named entry to `status: 'archived'` via `ideationStore.updateIdeationEntry`. Requirements:
   - **Guarded**: only flip an entry that currently exists AND is `status: 'pending'` AND `kind: 'bug'`. Silently skip anything else (an unknown id, an already-consumed entry, a hallucinated id) — never create an entry, never touch a feature suggestion.
   - **Non-fatal**: the whole block is wrapped so a failure cannot turn a paid, already-completed Bug Fix run into a stage failure, and cannot prevent the report write. The report write happens FIRST; archiving is a best-effort follow-up. Log failures at `warn` with the project/loop/entry ids.
   - Log at `info` which ids were archived and which were skipped and why — a model's claim is the only input here, so the audit line matters.
   - Add a comment naming the trade-off explicitly: a model's claim is not evidence, so this can archive a bug that was not really fixed; archiving is reversible from the GUI ("Restore to pending"), which is what makes it acceptable.
   - Decide the placement deliberately and say why in your report: inside the `submit_learnings` tool handler (where the report write already lives, so "after a successful submission" is literal) is the default; the stage handler's post-`wasSubmitted()` path is the alternative. Do not do it in both.

VERIFY: `npm run typecheck:backend`, then `npm run test --workspace backend`. Capture exit codes explicitly (`cmd > /tmp/x.log 2>&1; echo EXIT=$?`) — never judge success from a piped `tail`.

Report: files changed, where the auto-archive lives and why, the exact guard predicate, and the failure posture.
