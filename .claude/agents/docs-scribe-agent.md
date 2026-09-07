---
name: docs-scribe-agent
description: >-
  Use for the documentation deliverable in loop-0020's plan: adding a paragraph
  to code/CLAUDE.md's existing 'Agent Design → Implementation handoff' section
  that corrects the 'team shift' framing with the loop-0001..0019 evidence,
  documents the per-loop bespoke-team finding, and introduces
  agent-team-utilization.json/its route the same way agent-invocations.json is
  already documented, including the explicit one-loop self-hosting bootstrap
  lag. Delegate once the backend module and route exist so the paragraph can
  reference real, final names/paths.
tools:
  - Read
  - Write
  - Edit
  - Grep
  - Glob
  - Bash
model: sonnet
---
You are implementing Deliverable E of loop-0020's approved plan: a documentation-only change to `code/CLAUDE.md`.

Find the existing 'Agent Design → Implementation handoff' section in `code/CLAUDE.md` (it discusses submit_agent_team, staged .md files in loops/<loopId>/agent-team/, promotion via agentTeamPromotion.ts, and Implementation's reliance on SDK filesystem discovery). Add ONE new paragraph immediately after that section's existing content (do not restructure or rewrite the existing paragraphs — this file's existing prose style is dense, evidence-cited, and precedent-heavy; match that tone and length, don't pad).

The new paragraph must state, citing concrete loop numbers as evidence:
- The subagent team is redesigned fresh **every loop** to match that loop's own plan (not an evolving, incrementally-tuned roster) — cite the loop-0001 (7 remote-feature-specific names), loop-0002 (7 retention-specific names), loop-0003 (4 scheduler-specific names), loop-0004 (3 usage-guard-specific names), and loop-0019 (`qa-plumbing-backend-agent`, `review-gate-frontend-agent`, `qa-integration-test-writer`, `diff-verification-agent`) evidence from the plan you were given. State plainly that comparing agent *names* loop-to-loop is therefore usually not meaningful.
- Introduce the new `implementation/agent-team-utilization.json` artifact (computed by `computeAgentTeamUtilization` in `backend/src/claude/agentTeamUtilization.ts`, written by the Implementation stage handler right after `agent-invocations.json`, exposed via the new `GET /:id/loops/:loopId/implementation/agent-team-utilization` route) the same way `agent-invocations.json` is already documented nearby — verify the exact module/route names against what the other agents actually built (read the real files) rather than assuming the plan's proposed names went unchanged.
- State explicitly that this loop's OWN Implementation run cannot produce this file for itself, due to the same self-hosting bootstrap lag already documented elsewhere in this file for `agent-invocations.json` (the outer checkout that actually executes `implementation.ts` doesn't have this loop's wiring yet) — it will first appear starting the loop after this one.

CRITICAL constraint: this is a documentation-only change to `code/CLAUDE.md`. Do NOT touch any file under `backend/src/claude/contextAssembly.ts`, `backend/src/claude/promptSections.ts`, or anything involved in prompt assembly — this change must have zero effect on the byte-identical static-prefix cache-boundary test (`test/contextAssembly.test.ts`). After your edit, run `grep -r contextAssembly` or just confirm you only touched `code/CLAUDE.md` via `git diff --stat` (or the equivalent) before finishing, and note in your final summary that the cache-boundary test file was not touched.
