import fs from 'node:fs/promises';
import { evaluateHighUsage, getPlanUsage } from '../claude/planUsageService.js';
import { config } from '../config.js';
import { eventBus } from '../events/bus.js';
import * as paths from '../projects/paths.js';
import { listProjects, projectExists } from '../projects/projectStore.js';
import {
  type PipelineState,
  type RetryScheduleSuggestion,
  retryScheduleSuggestionSchema,
  type ScheduledTask,
  scheduledTaskSchema,
  type ScheduleRunLog,
  scheduleRunLogSchema,
  type ScheduleTrigger,
} from '../projects/schemas.js';
import { shortId } from '../utils/ids.js';
import { logger } from '../utils/logger.js';
import { OrchestratorError } from './errors.js';
import { loadState, pathExists } from './pipelineStore.js';
import { canTransition, isClaudeStage, type Stage } from './stateMachine.js';

/**
 * The Task Scheduler: defers the *start* of the next Claude stage to a later
 * point (an explicit time, or the plan's next 5-hour/weekly rate-limit reset)
 * instead of requiring a human to click Start, or auto-advancing immediately.
 * Modeled directly on retention.ts's shape (pure planning function + mutating
 * action + fire-and-forget trigger) and on scheduleAutoAdvance's fire-and-
 * forget posture for actually starting a stage.
 *
 * At most one pending task per project, stored at `schedule/task.json`
 * (sibling of `pipeline/` and `retention/`); creating a new one silently
 * replaces any prior one. `schedule/last-run.json` is overwritten on every
 * fire attempt, success or failure, exactly like `retention/log.json`.
 *
 * Scheduling only defers the *next stage's start*. Every synchronous side
 * effect of the review decision (or loop start) that led here — review.json,
 * edited-artifact merge, code/ revert on an IMPLEMENTATION_REVIEW rejection,
 * agent-team promotion on approval — has already happened by the time
 * `createScheduledTask` is called from orchestrator.ts; this module never
 * touches any of that.
 */

const WINDOW_DURATION_MS: Record<'next_5h_reset' | 'next_weekly_reset', number> = {
  next_5h_reset: 5 * 3600_000,
  next_weekly_reset: 7 * 24 * 3600_000,
};

// --- DI seam: breaks the orchestrator.ts <-> scheduler.ts import cycle ---
// orchestrator.ts imports createScheduledTask/registerStageStarter from here
// (to branch applyReview/startLoop on a schedule trigger and to wire the real
// stage starter), so this module must never import back from orchestrator.ts.
// `startStage` itself is registered unconditionally near the bottom of
// orchestrator.ts — there is only one real implementation, unlike the other
// `register*` seams in this codebase that exist purely so tests can opt in.

export type StageStarter = (
  projectId: string,
  opts: { maxConcurrent: number; resume?: boolean; resumeIfAvailable?: boolean },
) => Promise<PipelineState>;

let stageStarter: StageStarter | undefined;

export function registerStageStarter(fn: StageStarter): void {
  stageStarter = fn;
}

async function writeScheduledTask(projectId: string, task: ScheduledTask): Promise<void> {
  await fs.mkdir(paths.scheduleDir(projectId), { recursive: true });
  await fs.writeFile(paths.scheduledTaskPath(projectId), JSON.stringify(task, null, 2), 'utf8');
}

async function writeScheduleLastRun(projectId: string, log: ScheduleRunLog): Promise<void> {
  await fs.mkdir(paths.scheduleDir(projectId), { recursive: true });
  await fs.writeFile(paths.scheduleLastRunPath(projectId), JSON.stringify(log, null, 2), 'utf8');
}

/**
 * Creates (or silently replaces) the project's one pending scheduled task,
 * targeting the stage `state` is currently sitting on. Guards mirror
 * `startStage`'s own guards exactly, so a task can only ever be created for a
 * stage that is actually startable right now.
 *
 * For `'at'` triggers, `fallbackAt` stays unset — there is no probe
 * dependency to guard against. For the two reset triggers, `fallbackAt` is
 * computed at creation time as `now + <window duration> +
 * SCHEDULER_FALLBACK_BUFFER_MS`, which is the deadline `isDue` treats as
 * unconditionally due regardless of what `getPlanUsage()` reports.
 */
export async function createScheduledTask(
  projectId: string,
  state: PipelineState,
  trigger: ScheduleTrigger,
  opts: { resumeIfAvailable?: boolean; resume?: boolean } = {},
  now: Date = new Date(),
): Promise<ScheduledTask> {
  if (!isClaudeStage(state.currentStage)) {
    throw new OrchestratorError(
      `Current stage ${state.currentStage} is not a startable Claude stage.`,
    );
  }
  if (!canTransition(state.currentStatus, 'start')) {
    throw new OrchestratorError(
      `Stage ${state.currentStage} cannot be scheduled from status ${state.currentStatus}.`,
    );
  }

  const fallbackAt =
    trigger.type === 'next_5h_reset' || trigger.type === 'next_weekly_reset'
      ? new Date(
          now.getTime() + WINDOW_DURATION_MS[trigger.type] + config.schedulerFallbackBufferMs,
        ).toISOString()
      : undefined;

  const task = scheduledTaskSchema.parse({
    id: shortId(),
    loopId: state.currentLoopId,
    stage: state.currentStage,
    trigger,
    createdAt: now.toISOString(),
    fallbackAt,
    resumeIfAvailable: opts.resumeIfAvailable,
    resume: opts.resume,
  } satisfies ScheduledTask);

  await writeScheduledTask(projectId, task);
  eventBus.publish({
    type: 'schedule_created',
    projectId,
    loopId: task.loopId,
    stage: task.stage,
    data: { task },
  });
  return task;
}

/** Deletes the project's pending task, if any, and reports what was cancelled. */
export async function cancelScheduledTask(projectId: string): Promise<ScheduledTask | undefined> {
  const task = await getScheduledTask(projectId);
  if (!task) return undefined;
  await fs.rm(paths.scheduledTaskPath(projectId), { force: true });
  eventBus.publish({
    type: 'schedule_cancelled',
    projectId,
    loopId: task.loopId,
    stage: task.stage,
    data: { task },
  });
  return task;
}

export async function getScheduledTask(projectId: string): Promise<ScheduledTask | undefined> {
  const p = paths.scheduledTaskPath(projectId);
  if (!(await pathExists(p))) return undefined;
  return scheduledTaskSchema.parse(JSON.parse(await fs.readFile(p, 'utf8')));
}

export async function readScheduleLastRun(projectId: string): Promise<ScheduleRunLog | undefined> {
  const p = paths.scheduleLastRunPath(projectId);
  if (!(await pathExists(p))) return undefined;
  return scheduleRunLogSchema.parse(JSON.parse(await fs.readFile(p, 'utf8')));
}

/**
 * Reactive, consent-gated retry suggestion: called from `startStage`'s catch
 * block (orchestrator.ts) whenever a stage fails via
 * `StageSubmissionMissingError` — its submission tool never fired. If the
 * plan's usage is currently high, that is consistent with a rate-limit-caused
 * failure, so a suggestion is written for a human to explicitly accept or
 * dismiss. Never creates a `ScheduledTask` itself — only
 * `POST /:id/schedule/retry-suggestion/accept` does that, and only with
 * `acknowledgeRisks: true` in the body.
 *
 * Inherits `USAGE_BANNER_ENABLED`'s kill switch implicitly: `getPlanUsage()`
 * already returns `available: false` (and therefore `evaluateHighUsage`
 * returns zero breaches) when that probe is off or absent, so no separate
 * kill switch is needed here — same "decorative when absent" posture as the
 * usage banner itself.
 */
export async function maybeSuggestScheduledRetry(
  projectId: string,
  loopId: string,
  stage: Stage,
): Promise<void> {
  if (!config.schedulerEnabled) return;

  const usage = await getPlanUsage();
  const breaches = evaluateHighUsage(usage, config.usageHighUtilizationPct);
  if (!breaches.length) return;

  // `breaches.length` was just checked above, so `breaches[0]` is guaranteed
  // to exist — the `!` documents that runtime invariant for TS.
  const chosen = breaches.find((b) => b.window === 'five_hour') ?? breaches[0]!;
  const trigger: ScheduleTrigger =
    chosen.window === 'five_hour' ? { type: 'next_5h_reset' } : { type: 'next_weekly_reset' };
  const windowLabel = chosen.window === 'five_hour' ? '5-hour' : '7-day';

  const suggestion = retryScheduleSuggestionSchema.parse({
    id: shortId(),
    loopId,
    stage,
    createdAt: new Date().toISOString(),
    trigger,
    window: chosen.window,
    utilizationPct: chosen.utilizationPct,
    resetsAt: chosen.resetsAt,
    reason:
      `${stage} failed without producing its artifact, and the plan's ${windowLabel} usage window is at ` +
      `${chosen.utilizationPct}% — consistent with a rate limit. A retry can be scheduled for the next reset, ` +
      `but only with your explicit confirmation.`,
  } satisfies RetryScheduleSuggestion);

  await fs.mkdir(paths.scheduleDir(projectId), { recursive: true });
  await fs.writeFile(
    paths.retryScheduleSuggestionPath(projectId),
    JSON.stringify(suggestion, null, 2),
    'utf8',
  );
  eventBus.publish({
    type: 'retry_suggested',
    projectId,
    loopId,
    stage,
    data: { suggestion },
  });
}

export async function getRetryScheduleSuggestion(
  projectId: string,
): Promise<RetryScheduleSuggestion | undefined> {
  const p = paths.retryScheduleSuggestionPath(projectId);
  if (!(await pathExists(p))) return undefined;
  return retryScheduleSuggestionSchema.parse(JSON.parse(await fs.readFile(p, 'utf8')));
}

/** Deletes the project's pending retry suggestion, if any, and reports what was cleared. */
export async function clearRetryScheduleSuggestion(
  projectId: string,
): Promise<RetryScheduleSuggestion | undefined> {
  const suggestion = await getRetryScheduleSuggestion(projectId);
  if (!suggestion) return undefined;
  await fs.rm(paths.retryScheduleSuggestionPath(projectId), { force: true });
  return suggestion;
}

/**
 * Pure and testable: no I/O beyond the (cached, never-throwing) usage probe
 * read for reset triggers. THE FAIL-OPEN GUARANTEE lives here — a
 * `next_5h_reset`/`next_weekly_reset` task becomes due the instant
 * `now >= task.fallbackAt`, unconditionally, before the usage probe is ever
 * consulted. That must hold even with no probe registered at all (the usage
 * API is experimental and may be renamed out from under `getPlanUsage()` —
 * see CLAUDE.md's "a scheduler that silently stops scheduling is not
 * [acceptable]" note), which is exactly what makes the fallback a real
 * guarantee rather than a best-effort nicety.
 */
export async function isDue(task: ScheduledTask, now: Date): Promise<boolean> {
  if (task.trigger.type === 'at') {
    return now >= new Date(task.trigger.runAt);
  }

  // Fail-open deadline, checked first and independent of the probe below.
  if (task.fallbackAt && now >= new Date(task.fallbackAt)) {
    return true;
  }

  const usage = await getPlanUsage();
  const resetsAt =
    task.trigger.type === 'next_5h_reset' ? usage.fiveHour?.resetsAt : usage.sevenDay?.resetsAt;
  if (!resetsAt) return false;
  const parsedResetsAt = new Date(resetsAt);
  if (Number.isNaN(parsedResetsAt.getTime())) return false;
  return now >= parsedResetsAt;
}

/**
 * Re-validates a due task against the *current* pipeline state before firing:
 * the world may have moved on since the task was created (a human already
 * started/resumed the stage manually, or a later review decision superseded
 * it). That is not a failure — the task is deleted silently, with no error
 * and no last-run write, exactly like an already-consumed ideation entry.
 *
 * The task file is deleted unconditionally *before* any attempt to start the
 * stage, so a stage-starter failure can never leave a stale task behind to be
 * retried forever — there is no automatic retry, matching the posture of a
 * failed `scheduleAutoAdvance` (the stage is left `pending` for a human).
 */
async function runDueTask(projectId: string, task: ScheduledTask): Promise<void> {
  const state = await loadState(projectId);
  const stillValid =
    state !== null &&
    state.currentLoopId === task.loopId &&
    state.currentStage === task.stage &&
    canTransition(state.currentStatus, 'start');

  await fs.rm(paths.scheduledTaskPath(projectId), { force: true });

  if (!stillValid) {
    logger.info(
      { projectId, taskId: task.id, loopId: task.loopId, stage: task.stage },
      'scheduled task superseded by the time it came due; dropping silently',
    );
    return;
  }

  if (!stageStarter) {
    logger.warn(
      { projectId, taskId: task.id },
      'scheduler: no stage starter registered; dropping due task',
    );
    return;
  }

  try {
    await stageStarter(projectId, {
      maxConcurrent: config.maxConcurrentStageRuns,
      resume: task.resume,
      resumeIfAvailable: task.resumeIfAvailable,
    });
    const log = scheduleRunLogSchema.parse({
      at: new Date().toISOString(),
      ok: true,
      taskId: task.id,
      loopId: task.loopId,
      stage: task.stage,
      trigger: task.trigger,
    } satisfies ScheduleRunLog);
    await writeScheduleLastRun(projectId, log);
    eventBus.publish({
      type: 'schedule_fired',
      projectId,
      loopId: task.loopId,
      stage: task.stage,
      data: log,
    });
    logger.info({ projectId, loopId: task.loopId, stage: task.stage }, 'scheduled task fired');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const log = scheduleRunLogSchema.parse({
      at: new Date().toISOString(),
      ok: false,
      taskId: task.id,
      loopId: task.loopId,
      stage: task.stage,
      trigger: task.trigger,
      error: message,
    } satisfies ScheduleRunLog);
    await writeScheduleLastRun(projectId, log);
    eventBus.publish({
      type: 'schedule_fired',
      projectId,
      loopId: task.loopId,
      stage: task.stage,
      data: log,
    });
    logger.warn(
      { projectId, loopId: task.loopId, stage: task.stage, err: message },
      'scheduled task failed to start (non-fatal; left pending for a human)',
    );
  }
}

/**
 * One sweep across every project: fires each project's due task, if any.
 * Whole per-project body is wrapped in try/catch — modeled on
 * `triggerRetentionPrune`'s posture — so one project's failure (or having been
 * deleted mid-sweep) can never stop the scan of the others.
 */
export async function tickSchedulerOnce(now: Date = new Date()): Promise<void> {
  const projects = await listProjects();
  for (const project of projects) {
    try {
      // Narrows (does not close) the delete-project race between listProjects()
      // above and this project's own turn in the loop.
      if (!(await projectExists(project.id))) continue;

      const task = await getScheduledTask(project.id);
      if (!task) continue;
      if (!(await isDue(task, now))) continue;

      await runDueTask(project.id, task);
    } catch (err) {
      logger.warn(
        { projectId: project.id, err: err instanceof Error ? err.message : String(err) },
        'scheduler tick failed for project (non-fatal)',
      );
    }
  }
}

/**
 * Starts the background ticker. Must only ever be called from index.ts,
 * gated by `config.schedulerEnabled` — never from a test file, exactly like
 * `configureAutoAdvance`'s real (non-test) policy and the other generators
 * registered only in index.ts. `.unref()`d so it never keeps the process
 * alive on its own.
 */
export function startScheduler(pollIntervalMs: number): NodeJS.Timeout {
  const handle = setInterval(() => {
    void tickSchedulerOnce();
  }, pollIntervalMs);
  handle.unref?.();
  return handle;
}
