import path from 'node:path';
import { config } from '../config.js';
import { isSafeProjectId, loopDirName } from '../utils/ids.js';

export class InvalidProjectIdError extends Error {
  constructor(projectId: string) {
    super(`Invalid project id: ${JSON.stringify(projectId)}`);
    this.name = 'InvalidProjectIdError';
  }
}

export function projectsRoot(): string {
  return path.join(config.dataDir, 'projects');
}

/**
 * The root of every project path, and therefore the one place worth validating.
 *
 * Every other helper in this file composes this function, so a fail-closed check
 * here covers all of them — including any route added later that forgets its own
 * guard. That matters now that `deleteProject` does a recursive removal: without
 * this, an id of `../..` would resolve outside `projectsRoot()` and take
 * `data/` with it. Harmless before, because every consumer only ever opened a
 * specific named file underneath.
 */
export function projectDir(projectId: string): string {
  if (!isSafeProjectId(projectId)) throw new InvalidProjectIdError(projectId);
  const root = path.resolve(projectsRoot());
  const dir = path.resolve(root, projectId);
  // Belt and braces: the charset already excludes '.' and the separator, but
  // this is the check that still holds if someone loosens the charset later.
  if (dir !== root && !dir.startsWith(root + path.sep)) {
    throw new InvalidProjectIdError(projectId);
  }
  return dir;
}

export function projectJsonPath(projectId: string): string {
  return path.join(projectDir(projectId), 'project.json');
}

export function pipelineDir(projectId: string): string {
  return path.join(projectDir(projectId), 'pipeline');
}

export function stateJsonPath(projectId: string): string {
  return path.join(pipelineDir(projectId), 'state.json');
}

export function historyJsonlPath(projectId: string): string {
  return path.join(pipelineDir(projectId), 'history.jsonl');
}

/** Per-{loop, stage} accumulated Claude spend, used to enforce the per-stage budget caps. */
export function spendJsonPath(projectId: string): string {
  return path.join(pipelineDir(projectId), 'spend.json');
}

export function ideationDir(projectId: string): string {
  return path.join(projectDir(projectId), 'ideation');
}

export function loopsDir(projectId: string): string {
  return path.join(projectDir(projectId), 'loops');
}

export function loopDir(projectId: string, loopId: string): string {
  return path.join(loopsDir(projectId), loopId);
}

export function loopIdeaPath(projectId: string, loopId: string): string {
  return path.join(loopDir(projectId, loopId), 'idea.md');
}

/** Written by loopLifecycle.finalizeLoop when a loop closes out after BUGFIX. */
export function loopSummaryPath(projectId: string, loopId: string): string {
  return path.join(loopDir(projectId, loopId), 'loop.json');
}

/**
 * Autonomous Mode's per-loop flag (orchestrator/autonomousMode.ts). Loop-scoped
 * by design — sibling to `idea.md`/`loop.json` — so it is pruned for free when
 * `retention.ts` removes an old loop directory.
 */
export function loopAutonomousPath(projectId: string, loopId: string): string {
  return path.join(loopDir(projectId, loopId), 'autonomous.json');
}

/**
 * Per-loop model picker's persistence (orchestrator/loopModel.ts). Loop-scoped
 * by design — sibling to `autonomous.json`/`idea.md`/`loop.json` — so it is
 * pruned for free when `retention.ts` removes an old loop directory.
 */
export function loopModelPath(projectId: string, loopId: string): string {
  return path.join(loopDir(projectId, loopId), 'model.json');
}

export function planDir(projectId: string, loopId: string): string {
  return path.join(loopDir(projectId, loopId), 'plan');
}

export function planMdPath(projectId: string, loopId: string): string {
  return path.join(planDir(projectId, loopId), 'plan.md');
}

export function planSessionPath(projectId: string, loopId: string): string {
  return path.join(planDir(projectId, loopId), 'session.json');
}

export function planReviewPath(projectId: string, loopId: string): string {
  return path.join(planDir(projectId, loopId), 'review.json');
}

export function agentTeamDir(projectId: string, loopId: string): string {
  return path.join(loopDir(projectId, loopId), 'agent-team');
}

export function agentTeamManifestPath(projectId: string, loopId: string): string {
  return path.join(agentTeamDir(projectId, loopId), 'manifest.json');
}

export function agentTeamMdPath(projectId: string, loopId: string, agentName: string): string {
  return path.join(agentTeamDir(projectId, loopId), `${agentName}.md`);
}

export function agentTeamReviewPath(projectId: string, loopId: string): string {
  return path.join(agentTeamDir(projectId, loopId), 'review.json');
}

export function implementationDir(projectId: string, loopId: string): string {
  return path.join(loopDir(projectId, loopId), 'implementation');
}

export function implementationChangesDiffPath(projectId: string, loopId: string): string {
  return path.join(implementationDir(projectId, loopId), 'changes.diff');
}

/**
 * The `--stat` summary of the same change. Tiny and deterministic, and it
 * survives the diff body being truncated for a prompt — so a downstream stage
 * always sees the *shape* of the whole change even when it only gets part of
 * the text.
 */
export function implementationChangesStatPath(projectId: string, loopId: string): string {
  return path.join(implementationDir(projectId, loopId), 'changes.stat');
}

/**
 * Which subagents the Implementation stage actually delegated to via the
 * `Agent` tool, extracted from its SDK messages (`claude/agentInvocations.ts`)
 * and written unconditionally, even when empty — so Bug Fix (or a reviewer)
 * can verify delegation happened rather than trusting the model's own prose.
 */
export function implementationAgentInvocationsPath(projectId: string, loopId: string): string {
  return path.join(implementationDir(projectId, loopId), 'agent-invocations.json');
}

/**
 * How the Implementation stage's actual delegations (agent-invocations.json)
 * compare against Agent Design's proposed team (`agentTeamManifestPath`),
 * computed by `claude/agentTeamUtilization.ts` and written unconditionally,
 * even when the proposed team is unknown — same posture as
 * `implementationAgentInvocationsPath`.
 */
export function implementationAgentTeamUtilizationPath(projectId: string, loopId: string): string {
  return path.join(implementationDir(projectId, loopId), 'agent-team-utilization.json');
}

export function implementationCompletionPath(projectId: string, loopId: string): string {
  return path.join(implementationDir(projectId, loopId), 'completion.json');
}

export function implementationReviewPath(projectId: string, loopId: string): string {
  return path.join(implementationDir(projectId, loopId), 'review.json');
}

/** App-owned metadata (not part of the plan's original doc list): the code/ HEAD sha
 * captured right before the Implementation stage runs, so a rejection can hard-reset
 * back to it without needing to reverse-engineer "the commit before this one". */
export function implementationPreStageShaPath(projectId: string, loopId: string): string {
  return path.join(implementationDir(projectId, loopId), 'pre-stage-sha.txt');
}

export function bugfixDir(projectId: string, loopId: string): string {
  return path.join(loopDir(projectId, loopId), 'bugfix');
}

export function bugfixReportPath(projectId: string, loopId: string): string {
  return path.join(bugfixDir(projectId, loopId), 'report.md');
}

export function bugfixLearningsJsonlPath(projectId: string, loopId: string): string {
  return path.join(bugfixDir(projectId, loopId), 'learnings.jsonl');
}

export function knowledgeDir(projectId: string): string {
  return path.join(projectDir(projectId), 'knowledge');
}

export function knowledgeJsonlPath(projectId: string): string {
  return path.join(knowledgeDir(projectId), 'knowledge.jsonl');
}

export function knowledgeIndexPath(projectId: string): string {
  return path.join(knowledgeDir(projectId), 'knowledge-index.md');
}

/**
 * The maintained orientation map for this project's `code/` tree. App-owned and
 * deliberately *outside* `code/`: an IMPLEMENTATION_REVIEW rejection hard-resets
 * that tree, and `triggerRemotePush` publishes it to the user's own remote —
 * a map living there would be destroyed by the first and leaked by the second.
 */
export function repoMapPath(projectId: string): string {
  return path.join(knowledgeDir(projectId), 'repo-map.md');
}

export function codeDir(projectId: string): string {
  return path.join(projectDir(projectId), 'code');
}

export function liveAgentsDir(projectId: string): string {
  return path.join(codeDir(projectId), '.claude', 'agents');
}

export function watcherDir(projectId: string): string {
  return path.join(projectDir(projectId), 'watcher');
}

export function lastScannedCommitPath(projectId: string): string {
  return path.join(watcherDir(projectId), 'last-scanned-commit.txt');
}

export function suggestionsRawJsonlPath(projectId: string): string {
  return path.join(watcherDir(projectId), 'suggestions-raw.jsonl');
}

/**
 * Raw captured output of the on-demand Bug Hunt generator
 * (`watcher/bugHuntGenerator.ts`) — a sibling of `suggestions-raw.jsonl`,
 * same directory, same append-only shape.
 */
export function bugHuntRawJsonlPath(projectId: string): string {
  return path.join(watcherDir(projectId), 'bug-hunt-raw.jsonl');
}

/**
 * Overwritten on every Bug Hunt run — only the most recent run's outcome
 * matters to the UI, mirroring `retentionLogPath`/`scheduleLastRunPath`.
 */
export function lastBugHuntPath(projectId: string): string {
  return path.join(watcherDir(projectId), 'last-bug-hunt.json');
}

/**
 * Overwritten on every *failed* Bug Hunt run. Deliberately a separate file from
 * `lastBugHuntPath`: a failure must never destroy the last successful hunt's
 * `bugsFound`/`headSha`, so the two records coexist and the read route
 * (`GET /:id/ideation/bug-hunt/last`) returns whichever carries the later `at`.
 */
export function lastBugHuntErrorPath(projectId: string): string {
  return path.join(watcherDir(projectId), 'last-bug-hunt-error.json');
}

export function claudeSessionsDir(projectId: string): string {
  return path.join(projectDir(projectId), 'claude-sessions');
}

export function sessionIndexPath(projectId: string): string {
  return path.join(claudeSessionsDir(projectId), 'session-index.json');
}

/**
/**
 * Stray-write bookkeeping (orchestrator/strayWriteGuard.ts). Overwritten on
 * every check, like `retention/log.json`, so it always describes the most
 * recent stage rather than accumulating: the condition it reports is a live
 * property of another checkout, and a stale entry would be misleading.
 */
export function strayWriteLogPath(projectId: string): string {
  return path.join(projectDir(projectId), 'workspace', 'stray-writes.json');
}

/**
 * Retention bookkeeping (orchestrator/retention.ts) — a sibling of `pipeline/`
 * rather than nested inside it, since `pipelineStore.ts` treats `pipeline/` as
 * exclusively state-machine bookkeeping (history.jsonl/state.json).
 */
export function retentionDir(projectId: string): string {
  return path.join(projectDir(projectId), 'retention');
}

/** Overwritten on every run — only the outcome of the most recent prune matters to the UI. */
export function retentionLogPath(projectId: string): string {
  return path.join(retentionDir(projectId), 'log.json');
}

/**
 * Task Scheduler bookkeeping (orchestrator/scheduler.ts) — a sibling of
 * `pipeline/` and `retention/` rather than nested inside `pipeline/`, for the
 * same reason as `retentionDir`: `pipelineStore.ts` treats `pipeline/` as
 * exclusively state-machine bookkeeping (history.jsonl/state.json).
 */
export function scheduleDir(projectId: string): string {
  return path.join(projectDir(projectId), 'schedule');
}

/** At most one pending scheduled task per project. */
export function scheduledTaskPath(projectId: string): string {
  return path.join(scheduleDir(projectId), 'task.json');
}

/** Overwritten on every fire attempt (success or failure) — only the latest outcome matters to the UI. */
export function scheduleLastRunPath(projectId: string): string {
  return path.join(scheduleDir(projectId), 'last-run.json');
}

/** Append-only run history (JSONL), sibling of task.json/last-run.json. Never truncated automatically — matches history.jsonl's own precedent of unbounded growth. */
export function scheduleHistoryPath(projectId: string): string {
  return path.join(scheduleDir(projectId), 'runs.jsonl');
}

/**
 * At most one pending consent-gated retry suggestion per project (see
 * `RetryScheduleSuggestion`) — a sibling of `task.json` in the same
 * `schedule/` directory, never inside `pipeline/`.
 */
export function retryScheduleSuggestionPath(projectId: string): string {
  return path.join(scheduleDir(projectId), 'retry-suggestion.json');
}

/**
 * App-level self-update state — deliberately a sibling of `projects/` rather
 * than inside it: it describes the *server's own* checkout, not any one
 * project, and must survive the restart an update causes.
 */
export function appUpdateDir(): string {
  return path.join(config.dataDir, 'app-update');
}

export function appUpdateStatusPath(): string {
  return path.join(appUpdateDir(), 'status.json');
}

/** Patch notes are pinned to the exact range they describe, so a cached set can never be shown for a different update. */
export function appUpdateNotesPath(fromSha: string, toSha: string): string {
  return path.join(appUpdateDir(), `notes-${fromSha.slice(0, 12)}-${toSha.slice(0, 12)}.json`);
}

export { loopDirName };
