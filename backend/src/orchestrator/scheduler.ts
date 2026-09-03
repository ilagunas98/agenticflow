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
 * Appends one entry to `schedule/runs.jsonl` — the append-only counterpart of
 * `writeScheduleLastRun`'s overwrite-only snapshot, mirroring
 * `pipelineStore.ts`'s `appendHistory` exactly (mkdir, then a single
 * `\n`-terminated JSON line via `fs.appendFile`). Never truncated or pruned
 * here; unbounded growth is the same accepted trade `history.jsonl` already
 * makes.
 */
export async function appendScheduleRun(projectId: string, log: ScheduleRunLog): Promise<void> {
  const full = scheduleRunLogSchema.parse(log);
  await fs.mkdir(paths.scheduleDir(projectId), { recursive: true });
  await fs.appendFile(paths.scheduleHistoryPath(projectId), `${JSON.stringify(full)}\n`, 'utf8');
}

/**
 * Reads `schedule/runs.jsonl`, most recent first. Returns `[]` when the file
 * doesn't exist yet (no run has ever fired), mirroring `readHistory`'s
 * `pathExists`-gated read. Default limit of 20 matches `SchedulePanel`'s
 * expected page size for callers that don't specify one.
 */
export async function readScheduleHistory(
  projectId: string,
  opts: { limit?: number } = {},
): Promise<ScheduleRunLog[]> {
  const limit = opts.limit ?? 20;
  const p = paths.scheduleHistoryPath(projectId);
  if (!(await pathExists(p))) return [];
  const raw = await fs.readFile(p, 'utf8');
  const entries = raw
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => scheduleRunLogSchema.parse(JSON.parse(line)));
  return entries.reverse().slice(0, limit);
}

type WindowName = 'five_hour' | 'seven_day';

function windowFor(trigger: ScheduleTrigger): WindowName | undefined {
  if (trigger.type === 'next_5h_reset') return 'five_hour';
  if (trigger.type === 'next_weekly_reset') return 'seven_day';
  return undefined;
}

function parseInstant(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : ms;
}

/**
 * Resolves a trigger to the single absolute instant the task will fire on,
 * ONCE, at creation. This is the whole fix for the moving-boundary bug: the
 * probe is consulted here and never again, so nothing the scheduler compares
 * against can move underneath it afterwards.
 *
 * `at` needs no probe. For the two reset triggers the window's current
 * `resets_at` is the real answer, clamped by `fallbackAt` so the fail-open
 * deadline stays an upper bound rather than a separate branch; with no probe
 * (every test environment, `dev:stub`, or an SDK that renamed the usage API)
 * `fallbackAt` simply *is* the deadline, which is exactly the fail-open
 * guarantee it always was.
 *
 * `getPlanUsage()` never throws and is cached, so this adds no failure mode to
 * `applyReview`'s post-side-effect call path — only, on a cold cache, one
 * probe spawn's latency.
 */
async function resolveCreationDeadline(
  trigger: ScheduleTrigger,
  fallbackAt: string | undefined,
  now: Date,
): Promise<{ dueAt: string; createdWhileConstrained?: boolean }> {
  if (trigger.type === 'at') return { dueAt: trigger.runAt };

  const window = windowFor(trigger)!;
  const usage = await getPlanUsage();
  const reported = window === 'five_hour' ? usage.fiveHour?.resetsAt : usage.sevenDay?.resetsAt;

  const boundary = parseInstant(reported);
  const fallback = parseInstant(fallbackAt);
  // One of the two always exists: `fallbackAt` is computed for exactly these
  // two trigger types. The `now` term is belt-and-braces for a caller that
  // somehow passes neither.
  const dueMs = Math.min(boundary ?? Infinity, fallback ?? Infinity);

  const createdWhileConstrained = evaluateHighUsage(
    usage,
    config.usageHighUtilizationPct,
  ).some((b) => b.window === window);

  return {
    dueAt: new Date(Number.isFinite(dueMs) ? dueMs : now.getTime()).toISOString(),
    createdWhileConstrained,
  };
}

/**
 * The deadline for a task written before `dueAt` existed. `at` keeps its own
 * timestamp; a reset trigger falls back to `fallbackAt`, which is the only
 * instant such a task was ever *guaranteed* to fire on anyway — the live
 * `resets_at` comparison it used to rely on could not observe its own reset.
 */
function resolveDueAt(task: ScheduledTask): string | undefined {
  if (task.dueAt) return task.dueAt;
  if (task.trigger.type === 'at') return task.trigger.runAt;
  return task.fallbackAt;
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
 * SCHEDULER_FALLBACK_BUFFER_MS`.
 *
 * The deadline the task actually fires on — `dueAt` — is resolved here too,
 * once, by `resolveCreationDeadline`, and is never recomputed afterwards.
 * That is the point: it is the only way the scheduler's predicate can be
 * monotone, since the live `resets_at` it used to compare against moves
 * forward at exactly the instant it would be reached. `fallbackAt` is now the
 * upper bound on `dueAt` rather than a separate first branch in `isDue`.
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

  const { dueAt, createdWhileConstrained } = await resolveCreationDeadline(
    trigger,
    fallbackAt,
    now,
  );

  const task = scheduledTaskSchema.parse({
    id: shortId(),
    loopId: state.currentLoopId,
    stage: state.currentStage,
    trigger,
    createdAt: now.toISOString(),
    fallbackAt,
    dueAt,
    createdWhileConstrained,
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
 * Is this task due, and what made it due? The scheduler's whole correctness
 * argument lives in this function, and it rests on one rule:
 *
 *   EVERY CONDITION HERE MUST BE MONOTONE — once true, it stays true.
 *
 * The poll loop can only ever *sample* the world every
 * `SCHEDULER_POLL_INTERVAL_MS`, so a condition that is true for an instant and
 * then false again is a condition it will usually miss. Both branches below
 * are level-triggered rather than edge-triggered:
 *
 *  - **The deadline.** `now >= dueAt`, where `dueAt` was resolved once at
 *    creation (`resolveCreationDeadline`) and never recomputed. This is the
 *    fail-open guarantee *and* the normal path, now the same mechanism rather
 *    than two: with no usage probe registered at all, `dueAt` is `fallbackAt`.
 *
 *    It replaces a comparison against the *live* `resets_at`, which read as
 *    equivalent and was not — that value advances by a whole window at the
 *    exact instant it would be reached, so the condition was true only for
 *    however long `getPlanUsage()`'s 5-minute cache kept serving the
 *    pre-rollover value. When a tick and a cache refresh coincided, the reset
 *    was missed entirely and the task waited a further whole window for
 *    `fallbackAt`. That is not hypothetical: it is what happened to
 *    loop-0005's AGENT_DESIGN task on 2026-08-31.
 *
 *  - **Capacity.** The window this task waits on is no longer over
 *    `USAGE_HIGH_UTILIZATION_PCT`. Also monotone in the sense that matters:
 *    miss it on one tick and the next tick still sees it, because it asks
 *    about the present rather than about an instant that has passed.
 *
 *    Gated on `createdWhileConstrained`, and that gate is load-bearing. A
 *    reset trigger means "wait until I have capacity again" only when the task
 *    was created *because* usage was high; a human who picks "at the next
 *    weekly reset" at 2% usage is deliberately deferring, and firing that on
 *    the next tick would be the same "defer became start now" failure the
 *    past-`runAt` check exists to refuse.
 */
export async function evaluateDue(
  task: ScheduledTask,
  now: Date,
): Promise<{ due: boolean; reason?: 'deadline' | 'capacity'; dueAt?: string }> {
  const dueAt = resolveDueAt(task);
  const dueMs = parseInstant(dueAt);

  if (dueMs !== undefined && now.getTime() >= dueMs) {
    return { due: true, reason: 'deadline', dueAt };
  }

  const window = windowFor(task.trigger);
  if (!window || !task.createdWhileConstrained) return { due: false, dueAt };

  // The probe is advisory here and nothing depends on it answering: if it is
  // absent or unavailable, `evaluateHighUsage` reports zero breaches, which
  // would read as "capacity is free". So require a *positive* reading before
  // acting on it — unknown must never be mistaken for recovered.
  const usage = await getPlanUsage();
  if (!usage.available) return { due: false, dueAt };
  const utilization =
    window === 'five_hour' ? usage.fiveHour?.utilization : usage.sevenDay?.utilization;
  if (utilization == null) return { due: false, dueAt };

  const stillConstrained = evaluateHighUsage(usage, config.usageHighUtilizationPct).some(
    (b) => b.window === window,
  );
  return stillConstrained ? { due: false, dueAt } : { due: true, reason: 'capacity', dueAt };
}

/** Thin predicate over `evaluateDue`, kept because most callers only need the boolean. */
export async function isDue(task: ScheduledTask, now: Date): Promise<boolean> {
  return (await evaluateDue(task, now)).due;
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
/** Writes `schedule/last-run.json`, appends the same entry to
 * `schedule/runs.jsonl`, and publishes it, in that order — three outcomes
 * (fired, too overdue, failed to start) all record themselves the same way,
 * so a failed automatic run is visible even to nobody watching the stream,
 * and now also survives in the history log rather than only the latest
 * snapshot. */
async function recordRun(projectId: string, log: ScheduleRunLog): Promise<void> {
  await writeScheduleLastRun(projectId, log);
  await appendScheduleRun(projectId, log);
  eventBus.publish({
    type: 'schedule_fired',
    projectId,
    loopId: log.loopId,
    stage: log.stage,
    data: log,
  });
}

async function runDueTask(
  projectId: string,
  task: ScheduledTask,
  due: { reason?: 'deadline' | 'capacity'; dueAt?: string },
  now: Date,
): Promise<void> {
  const state = await loadState(projectId);
  const stillValid =
    state !== null &&
    state.currentLoopId === task.loopId &&
    state.currentStage === task.stage &&
    canTransition(state.currentStatus, 'start');

  await fs.rm(paths.scheduledTaskPath(projectId), { force: true });

  // Catching up is the poll loop's job — a task due while the process was
  // restarting fires seconds late on the next tick, and should. But a task due
  // *days* ago means the machine was off or the app was down that whole time,
  // and a paid Claude stage starting as a side effect of booting is a decision
  // a human should get to make. Measured from `dueAt`, so it only ever applies
  // to the deadline path; the capacity signal is about the present and has no
  // "overdue since" instant to measure from.
  const dueMs = due.reason === 'deadline' ? parseInstant(due.dueAt) : undefined;
  const overdueMs = dueMs === undefined ? 0 : now.getTime() - dueMs;
  if (stillValid && overdueMs > config.schedulerMaxOverdueMs) {
    const message =
      `Task was due ${Math.round(overdueMs / 3600_000)}h ago (at ${due.dueAt}), beyond the ` +
      `${Math.round(config.schedulerMaxOverdueMs / 3600_000)}h automatic-start limit. ` +
      'Start the stage manually if it is still what you want.';
    await recordRun(
      projectId,
      scheduleRunLogSchema.parse({
        at: now.toISOString(),
        ok: false,
        taskId: task.id,
        loopId: task.loopId,
        stage: task.stage,
        trigger: task.trigger,
        dueReason: due.reason,
        error: message,
      } satisfies ScheduleRunLog),
    );
    logger.warn(
      { projectId, taskId: task.id, overdueMs },
      'scheduled task too overdue to start automatically; dropped for a human',
    );
    return;
  }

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
      dueReason: due.reason,
    } satisfies ScheduleRunLog);
    await recordRun(projectId, log);
    logger.info(
      { projectId, loopId: task.loopId, stage: task.stage, dueReason: due.reason },
      'scheduled task fired',
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const log = scheduleRunLogSchema.parse({
      at: new Date().toISOString(),
      ok: false,
      taskId: task.id,
      loopId: task.loopId,
      stage: task.stage,
      trigger: task.trigger,
      dueReason: due.reason,
      error: message,
    } satisfies ScheduleRunLog);
    await recordRun(projectId, log);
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
      const due = await evaluateDue(task, now);
      if (!due.due) continue;

      await runDueTask(project.id, task, due, now);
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
