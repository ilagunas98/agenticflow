# AgenticFlow

**A self-hosted pipeline that builds software with Claude in repeating loops, with a human review gate at every step that matters.**

You describe a feature, and AgenticFlow takes it through **Ideation → Planning → Agent Design → Implementation → Bug Fix**, then back to Ideation for the next loop. Claude writes the plan, designs a team of Claude Code subagents for the job, writes the code and fixes bugs. You review the plan, the agent team and the diff in a web dashboard before anything moves forward.

![AgenticFlow overview](docs/screenshots/01-projects.png)

---

## How a loop works

```
Ideation ─► Planning ─► [Plan Review] ─► Agent Design ─► [Team Review]
   ▲                                                          │
   │                                                          ▼
   └── knowledge base ◄── Bug Fix ◄── [Impl. Review] ◄── Implementation
```

`[ ]` marks a human review gate.

| Stage | What Claude does | What you do |
|---|---|---|
| **Ideation** | Watches the repo after each loop and suggests ideas; can run a full-repo **Bug Hunt** on request | Add ideas and bug reports, then promote one to start a loop |
| **Planning** | Writes a plan with goals, approach, acceptance criteria, risks, open questions and token estimates | **Approve, edit or reject** the plan and answer its open questions |
| **Agent Design** | Designs a team of real Claude Code subagents (`.claude/agents/<name>.md`), choosing tools and models for each | **Review the team**, edit any agent in place, and approve to commit it to the repo |
| **Implementation** | Builds the feature in the project's own git repo, handing work to the approved subagents | **Review the diff**. Rejecting it resets the code to the commit from before the stage ran |
| **Bug Fix** | Fixes problems in the new code and any open bug reports, then records what it learned | Nothing. Learnings go into the knowledge base that future loops read |

The app owns the state machine and decides when Claude runs. All state lives in plain files under `backend/data/projects/<id>/`, with no database, so everything survives restarts. A stage that was running when the server stopped is marked as interrupted and never resumed silently. You choose **Resume** to pick its Claude session back up.

## Screenshots

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/03-project-detail.png" alt="Project dashboard"><br><sub><b>Project dashboard:</b> pipeline progress, spend, time spent in each stage, review wait time and token usage per stage.</sub></td>
    <td width="50%"><img src="docs/screenshots/02-plan-review.png" alt="Plan review"><br><sub><b>Plan review:</b> the plan's summary and risks, with one-click answers to Claude's open questions.</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/04-agent-team-review.png" alt="Agent team review"><br><sub><b>Agent team review:</b> each card becomes a Claude Code subagent definition when you approve.</sub></td>
    <td><img src="docs/screenshots/05-implementation-review.png" alt="Implementation review"><br><sub><b>Implementation review:</b> completion summary, known issues, which subagents were used, and the full diff.</sub></td>
  </tr>
  <tr>
    <td><img src="docs/screenshots/06-running-stage.png" alt="Running stage"><br><sub><b>Live stage:</b> a stage in progress, with spend by stage and estimates for the stages still to come.</sub></td>
    <td><img src="docs/screenshots/07-ideation.png" alt="Ideation inbox"><br><sub><b>Ideation:</b> features and bug reports, with per-loop model choice and Autonomous Mode.</sub></td>
  </tr>
  <tr>
    <td colspan="2"><img src="docs/screenshots/08-knowledge-base.png" alt="Knowledge base"><br><sub><b>Knowledge base:</b> pitfalls, conventions and architecture notes collected over many loops and given to every later stage.</sub></td>
  </tr>
</table>

## Features

- **Human review gates** after Planning, Agent Design and Implementation. Rejecting at any gate sends your notes back to Claude for the retry, and you can rewind to an earlier stage.
- **Agent teams as real subagents.** The Agent Design stage writes standard Claude Code subagent files, and Implementation hands work to them. A utilization report shows whether the team was actually used.
- **A knowledge base that keeps growing.** Each Bug Fix run records learnings that later Planning, Agent Design and Implementation prompts include. A maintained repo map also saves each stage from re-exploring the codebase from scratch.
- **Repo watcher and Bug Hunt.** After each loop, a small model reads the new commits and suggests ideas. You can also run a full-repo scan for latent bugs. Bug reports flow into the next Bug Fix stage and are archived automatically once addressed.
- **Spend and token tracking** for each loop and stage, with cache-hit rates, cost per loop, and Planning's token estimates for the stages ahead.
- **Usage-aware scheduling.** A stage can be put off until a set time or the next 5-hour or weekly rate-limit reset. You're warned before starting work when plan usage is high, and if a run fails it can offer a scheduled retry.
- **Per-loop model choice** (Haiku, Sonnet, Opus, or your CLI's default), checked against the models your account can actually use.
- **Autonomous Mode** for a single loop: every review gate is approved automatically (it only pauses when usage is high), and the loop ends in a pull request instead of a review queue.
- **Git integration.** Each project is its own git repo. When a loop finishes, Claude writes the commit messages and the code is pushed to a GitHub or other remote you configure, with retries. Remote changes are synced when a loop starts.
- **Safety rails.** Stage writes are limited to the project's `code/` folder. Auto-commit refuses to publish anything if a file in the working tree has a name that usually holds a secret (`.env`, key files and so on). It checks file names, not file contents.
- **Operations:** artifact retention (keeps the 20 most recent loops by default), in-app self-update with patch notes written by Claude, and `start.sh --install` to run it as a systemd user service.

## Tech stack

| Layer | Stack |
|---|---|
| Backend | Node.js, TypeScript, Fastify, Zod, [Claude Agent SDK](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk), simple-git, vitest |
| Frontend | React 19, Vite, TanStack Query, React Router, framer-motion |
| Persistence | Plain files (JSON, JSONL, Markdown with frontmatter); no database |
| Repo | npm workspaces monorepo (`backend`, `frontend`) |

## Getting started

### Prerequisites

- **Node.js 20.19+ or 22.12+** and npm
- **git**
- **Claude access:** either a logged-in [Claude Code](https://docs.claude.com/en/docs/claude-code) CLI session on the host (the SDK uses it automatically) or an `ANTHROPIC_API_KEY` in `backend/.env`. The usage banner and rate-limit-based scheduling need a claude.ai subscription session.

### Install and run

```bash
git clone https://github.com/ilagunas98/agenticflow.git
cd agenticflow
npm install
cp backend/.env.example backend/.env   # then edit as needed

./restart.sh start      # backend on :4100, web GUI on :5173
./restart.sh status     # check what's up
./restart.sh logs backend
```

Open **http://localhost:5173**, create a project, and submit your first feature idea.

To start AgenticFlow on every reboot as a systemd user service:

```bash
./start.sh --install
```

Or run each side by hand:

```bash
npm run dev:backend     # Fastify API (tsx watch)
npm run dev:frontend    # Vite dev server, proxies /api to the backend
```

### Try it without spending anything

The stub server registers no Claude stage handlers. Every stage then finishes through `POST /api/projects/:id/stage/complete-stub`, so you can click through whole loops, including review gates, promotion and loop restarts, at no cost:

```bash
PORT=4199 DATA_DIR=/tmp/agenticflow-scratch npm run dev:stub --workspace backend
VITE_BACKEND_ORIGIN=http://localhost:4199 npm run dev:frontend
npm run seed:toy        # optional: a toy "CLI todo app" project
```

## Configuration

All settings are environment variables in `backend/.env`. [`backend/.env.example`](backend/.env.example) documents each one. The most important are:

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `4100` | API port |
| `AUTH_TOKEN` | *(unset)* | Bearer token for the API. **If unset, auth is off.** Set it on anything reachable from another machine. |
| `DATA_DIR` | `./data` | Where projects, loops and the knowledge base live |
| `AUTO_ADVANCE` | `true` | Start the next Claude stage as soon as a gate is approved. Set `false` to start every stage by hand. |
| `MAX_CONCURRENT_STAGE_RUNS` | `2` | How many Claude stages can run at once across all projects |
| `AUTO_PUSH_ENABLED` / `AUTO_COMMIT_ENABLED` | `true` | Commit and push `code/` when a loop finishes |
| `SUGGESTIONS_MODEL` / `BUG_HUNT_MODEL` | Haiku 4.5 | Models for the repo watcher and Bug Hunt |
| `RETENTION_KEEP_LOOPS` | `20` | How many recent loop folders to keep per project |
| `SCHEDULER_ENABLED` | `true` | Allow stage starts to be put off until later |

The in-app **Help** page explains how to connect a GitHub repo (token or SSH), publishing, scheduling, retention, usage limits and updates.

> [!WARNING]
> Implementation and Bug Fix run Claude Code with `bypassPermissions`, so they can run commands and edit files on the host without asking. Writes are limited to each project's `code/` folder, but you should run AgenticFlow on a machine or VM you're comfortable handing to an agent. The Vite dev server listens on all interfaces so you can reach it over your LAN. Set `AUTH_TOKEN` before exposing it.

## Project layout

```
agenticflow/
├── backend/
│   ├── src/
│   │   ├── api/            # Fastify routes (projects, pipeline, loops, ideation, schedule, …)
│   │   ├── orchestrator/   # state machine, stage handlers, loop lifecycle, scheduler, retention
│   │   ├── claude/         # Agent SDK client, prompt assembly, spend/token accounting
│   │   ├── git/            # local repo ops, remotes, secret guard, PRs
│   │   ├── knowledge/      # knowledge base + repo map
│   │   ├── watcher/        # suggestion generator and Bug Hunt
│   │   └── update/         # in-app self-update
│   └── scripts/            # stub server, seed scripts
├── frontend/src/
│   ├── pages/              # Overview, Project, Review, Ideation, Knowledge, Schedule, Help
│   └── components/
├── start.sh / restart.sh   # service management
└── CLAUDE.md               # detailed architecture notes and known traps
```

Each project's data looks like this:

```
data/projects/<id>/
├── project.json
├── pipeline/   state.json, history.jsonl (append-only source of truth), spend.json
├── loops/<loop-id>/   idea.md, plan/, agent-team/, implementation/, bugfix/
├── ideation/   the idea and bug-report inbox
├── knowledge/  knowledge.jsonl, repo-map.md
└── code/       the project's own git repository
```

## Development

```bash
npm run typecheck:backend
npm run test:backend            # vitest
npm run test:frontend           # vitest + jsdom
npm run lint --workspace frontend
npm run build:frontend
npm run ui:shots --workspace frontend   # screenshot every route at several viewports
```

[`CLAUDE.md`](CLAUDE.md) holds the full architecture notes: how the state machine works, the Agent Design → Implementation handoff, prompt caching, and a list of known gaps and traps. Read it before making structural changes.
