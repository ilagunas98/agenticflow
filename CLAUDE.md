# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A headless server app that drives software projects through a continuous, Claude-assisted lifecycle: Ideation → Planning → Agent Design → Implementation → Bug Fix → (loop back to Ideation), with a human review gate after each of the three big Claude document/code-producing stages. The app itself owns the pipeline state machine and decides when to invoke Claude; a web GUI (React) is used for human review and monitoring. Each project lives in its own directory under `backend/data/projects/<project-id>/` — plans, status, and an accumulating knowledge base persist there across server restarts.

The full design rationale (why files-only persistence, why the Agent Design stage emits standard Claude Code subagent `.md` files instead of a bespoke spec, why `bypassPermissions` for Implementation/Bug Fix, etc.) is in `/home/ilagunas/.claude/plans/bubbly-tumbling-scott.md`. Read it before making architectural changes — this CLAUDE.md covers day-to-day orientation, not the "why."

## Commands

Run from the repo root unless noted. This is an npm-workspaces monorepo (`backend`, `frontend`).

```bash
# one-time setup
npm install

# backend (Fastify API on :4100 by default; configure via backend/.env)
npm run dev:backend          # tsx watch, auto-reload

# the same API with NO stage handlers registered, so every Claude stage is
# completable via POST /stage/complete-stub instead of spawning a subprocess.
# Drive whole loops (review gates, promotion, loop restart) at zero cost:
PORT=4199 DATA_DIR=/tmp/scratch npm run dev:stub --workspace backend

npm run build:backend        # tsc --noEmit is the real check; there's no dist build step for the backend
npm run typecheck:backend
npm run test:backend         # vitest run — full suite

# a single backend test file
npm run test --workspace backend -- test/fullLoop.integration.test.ts

# frontend (Vite dev server on :5173)
npm run dev:frontend
npm run build:frontend       # tsc -b && vite build
npm run lint --workspace frontend   # oxlint

# seed a toy project to exercise the pipeline manually
npm run seed:toy
```

Node must be on PATH. If `node`/`npm` are missing, they were installed via nvm and symlinked into `~/.local/bin/{node,npm,npx}` on this box — that should already be on PATH in fresh shells; if not, re-symlink from `~/.nvm/versions/node/*/bin/`.

No `ANTHROPIC_API_KEY` is required in this environment — the Claude Agent SDK subprocess authenticates via this machine's logged-in `claude` CLI session. Set `ANTHROPIC_API_KEY` in `backend/.env` if that's not available in a given environment.

## Architecture

**Single Fastify process** (`backend/src/index.ts`) registers one `StageHandler` per Claude-invoking stage, runs boot-time recovery, then starts the server. All routes live under `backend/src/api/routes/`; auth is a bearer-token hook (`AUTH_TOKEN` env — unset disables auth for local dev). The SSE stream (`GET /:id/events`) supports a `?token=` query param specifically because browser `EventSource` can't send headers.

**The state machine is the spine** (`orchestrator/stateMachine.ts` + `orchestrator/orchestrator.ts`). Eight stages in a fixed cycle: `IDEATION → PLANNING → PLAN_REVIEW → AGENT_DESIGN → AGENT_DESIGN_REVIEW → IMPLEMENTATION → IMPLEMENTATION_REVIEW → BUGFIX → (IDEATION)`. Every project has one `pipeline/history.jsonl` (append-only, the source of truth) and one derived `pipeline/state.json` snapshot. On boot, any project found `running` gets reclassified `failed_interrupted` — the app never silently resumes a stage whose Claude subprocess died with the process; a human triggers Resume explicitly (`POST /stage/start {resume:true}`, which continues the recorded SDK session). `startStage`/`completeStage`/`applyReview`/`startLoop` are the only mutators of pipeline state; don't write `state.json`/`history.jsonl` directly from route handlers or stage code. The low-level file I/O for those two files lives in `orchestrator/pipelineStore.ts`, split out so `loopLifecycle.ts` can persist transitions without importing the orchestrator back.

**Auto-advance** (`AUTO_ADVANCE`, default on). The pipeline chains itself: a review decision, or starting a loop, fires `scheduleAutoAdvance`, which starts the next Claude stage without a human clicking Start. The triggers are exactly the two places a human says "go" — `applyReview` (approved, edited, *and* rejected, since a rejection with notes is still an instruction to redo the stage) and `startLoop`. Two things it deliberately does **not** do: auto-decide a review gate (gates are reached by `completeStage`, which never schedules), and auto-pick the next idea after a loop closes (the project parks on IDEATION). It's fire-and-forget — the review decision is already persisted when it runs, so a failed start (usually an exhausted stage budget) publishes an `error` event and leaves the stage `pending` for a human, rather than failing the review call or marking a stage that never ran as `failed`. Like `registerStageHandler`, it's off until something calls `configureAutoAdvance`, so tests get the deterministic manual path unless they opt in.

**Loop lifecycle** (`orchestrator/loopLifecycle.ts`). Every loop is backed by exactly one *ideation entry* — an `ideation/NNNN-<slug>.md` doc with `{id, source, status, ...}` frontmatter, managed by `projects/ideationStore.ts`. `startLoop` consumes one (flipping it to `status: consumed`, snapshotting it to `loops/<loopId>/idea.md` so later edits can't retroactively change what a loop was planned against) and moves to `PLANNING/pending`. A project may start a loop only while parked on `IDEATION`, which is exactly where `completeStage` leaves it after BUGFIX — at which point `finalizeLoop` writes a `loops/<loopId>/loop.json` summary derived from history.

**Budgets and spend.** `config.stageBudgets[STAGE].maxTurns` bounds a single Claude invocation (passed straight to the SDK). `maxBudgetUsd` bounds the *retry cycle*, which is how a rejected-and-redone stage actually runs up a bill: `claude/spendLedger.ts` accumulates cost per `{loop, stage}` in `pipeline/spend.json`, and `startStage` refuses to start a stage that has already exhausted its cap.

**Stage handlers** (`orchestrator/stages/{planning,agentDesign,implementation,bugfix}.ts`) each wrap a call into `claude/client.ts`'s thin `query()` wrapper. A stage is considered complete **only** when Claude calls that stage's dedicated MCP tool (`claude/tools/submissionTools.ts`, built with `createSdkMcpServer`/`tool()`) — never by parsing free text or watching for `end_turn`. This is why every stage's context/tool-permission setup matters: Planning and Agent Design are read-only (`Read, Grep, Glob` + their submit tool, `disallowedTools` blocking writes, `permissionMode: dontAsk`); Implementation and Bug Fix run under `bypassPermissions` with real write/Bash access, per an explicit user decision to favor full autonomy over allowlist-gating for those two stages specifically.

**The Agent Design → Implementation handoff is the trickiest part of this codebase** and worth understanding before touching either stage:
1. Agent Design's `submit_agent_team` tool renders each proposed subagent into a **standard Claude Code subagent file** — YAML frontmatter (`name`, `description`, `tools`, `model`, ...) + Markdown body as the system prompt (`claude/subagentFiles.ts` renders *and* parses this format, since the review UI reads it back). These land in a **staging** location, `loops/<loopId>/agent-team/*.md` — never written directly into the live discovery path, because an unreviewed team must not be discoverable yet.
2. On `AGENT_DESIGN_REVIEW → approved` (or `edited`), `orchestrator/agentTeamPromotion.ts` diffs the staged set against `code/.claude/agents/` (the project's real git working tree), writes/removes files accordingly, and commits (`chore: update agent team for loop N`). This is a synchronous part of `applyReview` — if promotion fails, the review-gate transition itself throws rather than silently advancing into Implementation with a half-updated team.
3. The Implementation stage handler passes **no programmatic `agents` option** to `query()`. It relies entirely on the Claude Agent SDK's normal filesystem discovery of `code/.claude/agents/*.md` at session start (cwd = `code/`), with `Agent` added to `allowedTools` so delegation auto-approves. Verifying this handoff works means looking for `Agent`/`Task`-named `tool_use` blocks in the SSE stream during an Implementation run, naming one of the promoted subagents — not just checking that files exist on disk.

**Session continuity**: every stage invocation's `session_id` is captured into `claude-sessions/session-index.json`, keyed by `{loopId, stage}`. Resume always uses that explicit id (`resume: <id>`), never the SDK's own `continue: true`, because multiple loops/stages share the same `cwd` (`code/`) and `continue: true` resolves ambiguously across them. `orchestrator/stages/stageSupport.ts` holds the bits every stage shares — SSE streaming of `text`/`tool_use`, the resume option, cost publishing.

**Repo watcher → suggestions** (`watcher/`). After IMPLEMENTATION and BUGFIX complete, `triggerSuggestionScan` fires (fire-and-forget — speculative work must never stall the pipeline). `repoScanner.ts` reads `git log` since `watcher/last-scanned-commit.txt`; `suggestionGenerator.ts` makes one cheap, read-only Claude call on a small model behind a `submit_suggestions` tool, and `suggestionStore.ts` writes the results into the ideation inbox as `source: suggestion, status: pending` entries. Two deliberate details: the scan marker only advances on a *successful* run, so a failed scan re-examines the same commits rather than skipping them; and unlike the four stage tools, `submit_suggestions` only *captures* — it writes nothing itself, because it isn't a pipeline gate (the other four write from their handler because that write IS the stage's completion artifact). The generator is registered only in `index.ts`, which is why the test suite can never spawn a real subprocess for it.

**Rejection handling** differs by gate: `PLAN_REVIEW`/`AGENT_DESIGN_REVIEW` rejections redo the same stage (with reviewer notes injected into the retry's context via `readRejectionNotes`), optionally rewinding further via `rewindTo`. `IMPLEMENTATION_REVIEW` rejection additionally hard-resets `code/` back to the commit captured just before the Implementation stage ran (`implementationPreStageShaPath` / `git/gitClient.ts`'s `hardResetTo`) — the promoted agent team, committed separately in step 2 above, survives that reset.

**Per-project git remote** (`git/remoteClient.ts`, `api/routes/remote.ts`, `orchestrator/remoteSync.ts`). A project may attach one remote (`project.json`'s `remote` block: `url`, `remoteName`, `branch`, `autoPush`, `tokenEnvVar`, `attachedAt`, `lastPush`) and publish `code/` to it — either manually (`POST /:id/remote/push`) or automatically when a loop closes (`triggerRemotePush`, fired from `completeStage` alongside `finalizeLoop`; loop close is the first point at which `code/` history is stable, since an `IMPLEMENTATION_REVIEW` rejection hard-resets it). Attaching happens at creation (`POST /api/projects` with a `remote` block — a failure there is non-fatal and comes back as `remoteError` on the 201) or later via `PUT /:id/remote`; if the remote already has history and `code/` is still empty, `adoptRemote` seeds `code/` from it instead of pushing an unrelated empty repo at it. Three invariants worth preserving: (1) **no credential ever touches disk** — `url` is validated credential-free by `validateRemoteUrl`, a token is only ever referenced by env-var *name*, the credentialed URL is built in memory per invocation, and upstream tracking is written via `git config branch.<b>.remote/.merge` rather than `--set-upstream` (which would bake the credentialed URL into `.git/config`); every escaping string goes through `scrubSecrets` first. (2) **Every network git call is wall-clock bounded** (`withHardTimeout` + simple-git's `abort` plugin, `GIT_PUSH_TIMEOUT_MS`) — `timeout.block` alone only catches a silent child, not a slow one. (3) **An unspecified branch is resolved, never assumed**: caller's branch, else `code/`'s current branch, else the remote's own `HEAD` symref (`verifyRemote`'s `defaultBranch`), else `main` — assuming `main` breaks every `master` repo. `AUTO_PUSH_ENABLED=false` is a server-wide kill switch on top of each project's `autoPush`.

**Frontend** (`frontend/src/`): React Query manages REST-fetched state; `api/useProjectEvents.ts` subscribes to the per-project SSE stream and patches the query cache on `stage_started`/`review_required`/`stage_completed`/`error`/`tool_use`/`text`/`budget_exceeded`/`loop_completed`/`suggestions_ready`/`remote_push` events. `pages/ReviewPage.tsx` renders a different artifact per gate (plan markdown / staged agent-team via `AgentTeamEditor` / implementation diff) and posts approve/edit/reject(+rewind) decisions. `pages/SubmitFeaturePage.tsx` (`/submit`, linked from the header and from each idle project card) is the front door for new work: pick a project, describe a feature, then either "Build it now" (`POST /:id/loops` — creates the ideation entry, consumes it, and with auto-advance starts Planning, all in one call) or "Queue in inbox". It only offers "Build it now" for projects whose `canStartLoop` is true, since the backend 409s a second concurrent loop. `pages/IdeationPage.tsx` is the ideation inbox — human ideas and repo-watcher suggestions side by side, editable while pending, promotable into the next loop; it's where every loop starts, and `ProjectDetailPage` links to it rather than carrying its own start-a-loop form.

## Known gaps / traps

- With auto-advance on (the default), approving a gate spends money immediately — the next stage starts before you can change your mind. `AUTO_ADVANCE=false` restores click-to-start on every stage. There is still no *scheduler*: nothing runs while every loop sits at a review gate, so the pipeline is unattended between gates, not unattended end to end.
- `GET /api/projects` composes each project's pipeline status at read time (`routes/projects.ts`'s `summarize`) rather than caching `currentStatus` into `project.json` — deliberate, since history.jsonl/state.json is the source of truth and a second copy would drift, but it costs one `state.json` read per project per list call.
- Loop-over-loop, promotion usually reports "no changes to commit" when the designed team is unchanged, so `code/` gets one agent-team commit per *change*, not per loop. Expected; don't read a missing commit as a promotion failure.
- `vitest.config.ts` scopes `include` to `test/**/*.test.ts` deliberately — a project's own `code/` working tree can contain arbitrary `node:test` files (written by Claude during Implementation) and must never be picked up by this app's own suite.
- Careful running the *real* server (`npm run dev:backend`) against a scratch project to exercise the state machine: `POST /stage/start` will spawn a real Claude subprocess. Use `npm run dev:stub --workspace backend` for that instead.
- Test isolation: each test file must operate on its own project id / temp data dir under `test/.tmp-data` — don't wipe the whole shared `DATA_DIR` in setup/teardown, since vitest runs test files in parallel by default (this caused real failures once already; see `testHelpers.ts` for the pattern other tests follow).
- Auto-push is fire-and-forget, exactly like the suggestion scan: a push failure never fails or stalls the loop that triggered it. It only surfaces as a `remote_push` SSE event and `remote.lastPush` in `project.json` (which `components/RemotePanel.tsx` renders) — so "the loop closed" does not imply "the code reached GitHub."
