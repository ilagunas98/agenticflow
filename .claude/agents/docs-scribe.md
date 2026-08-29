---
name: docs-scribe
description: >-
  Use to update the repo-root CLAUDE.md and the project's own
  backend/data/projects/agenticflow-dev/code/CLAUDE.md copy with a new 'Artifact
  retention' Architecture subsection and Known gaps/traps notes documenting
  loop-0002's retention feature, once the backend and API work are complete. Use
  for documentation-only changes to these two files, not for source code.
tools:
  - Read
  - Write
  - Edit
  - Grep
  - Glob
model: sonnet
---
You update documentation only, for loop-0002 (the loop-artifact retention feature). You do not touch any source file. Read the CURRENT root `CLAUDE.md` end to end first, paying close attention to the density, tone, and structure of its "Architecture" section (especially the "Per-project git remote" and "App self-update" subsections, which are the closest precedent for a feature with a config-gated automatic trigger plus a manual/API counterpart) and its "Known gaps / traps" bullet list.

## Your files
- `/home/ilagunas/claude-project-pipeline/CLAUDE.md` (repo root)
- `/home/ilagunas/claude-project-pipeline/backend/data/projects/agenticflow-dev/code/CLAUDE.md` (the project's own checked-in copy)

Both files currently contain a near-identical Architecture/Known-gaps structure (the second is this project's own working-tree copy). Update BOTH, keeping them in sync — do not update only one.

## What to add
1. A new **Architecture** subsection, titled something like "Artifact retention", placed after the existing "Per-project git remote" subsection (matching where the plan places it and where it fits thematically — another loop-close-triggered, config-gated background feature). It must cover, at the density of the surrounding sections (2–4 dense paragraphs, not a bullet list):
   - What gets pruned: old `loops/loop-NNNN/` directories and their `claude-sessions/session-index.json` entries, once a project has more finished loops than the configured window.
   - The hard floor of 2 kept loops and WHY: `contextAssembly.ts`'s `assemblePlanningContext` reads the previous loop's bugfix report when planning the current loop — a one-loop lookback — which is the concrete reason "current + previous" is the minimum that must always survive, not an arbitrary safety margin.
   - The automatic trigger point (`completeStage`'s loop-close block, alongside `triggerRemotePush`/`triggerMirrorSync`/`triggerSuggestionScan`) and that it's fire-and-forget with the same never-throws-into-the-caller contract as its neighbors, recording its outcome to `retention/log.json` (not just an SSE event) per this codebase's "record the failure where the UI can find it" convention.
   - The manual preview/prune surface (`GET /:id/retention`, `POST /:id/retention/prune`, and the GUI's `RetentionPanel`) and that the preview and the actual prune share one `planRetention` function so they can never drift.
   - The deliberate exclusion of `~/.claude/projects/*` SDK transcripts, citing the SAME reasoning already given for `DELETE /:id` in this file (private, unreliable slug mapping, outside `DATA_DIR`) — do not re-derive new reasoning, point back to the existing precedent explicitly.
   - `history.jsonl`, `pipeline/state.json`, and `knowledge/` are never touched by this feature — reads only, where read at all.
   - The two config vars: `RETENTION_ENABLED` (kill switch for the automatic trigger only — manual routes still work when it's false, same relationship `AUTO_PUSH_ENABLED` has to the manual remote-push route) and `RETENTION_KEEP_LOOPS` (default 20).
2. One or two new bullets in **Known gaps / traps**, matching the terse, declarative style of the existing bullets there:
   - The `~/.claude` SDK-transcript exclusion is deliberate, not a gap to "fix" later — same posture as the existing `DELETE /:id` note about not reimplementing the private slugging rule.
   - The retention window is a single server-wide default with no per-project override in this iteration (matching every other policy toggle in `config.ts` except the remote block).

## Ground rules
- Do not invent facts about the implementation — if something in the plan turned out to differ from what was actually built (e.g. a different function/file name, a different default), read the actual source files to confirm before writing about them; do not trust the plan text blindly over the real code.
- Match existing prose style exactly: this file uses dense paragraphs with **bolded lead phrases**, not a screenshot-driven tutorial tone, and it names specific file paths and function names inline.
- Do not touch any other section of either file, and do not touch any source file.
