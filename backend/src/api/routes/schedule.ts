import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getPlanUsage } from '../../claude/planUsageService.js';
import { config } from '../../config.js';
import { loadState, OrchestratorError } from '../../orchestrator/orchestrator.js';
import {
  cancelScheduledTask,
  clearRetryScheduleSuggestion,
  createScheduledTask,
  getRetryScheduleSuggestion,
  getScheduledTask,
  readScheduleHistory,
  readScheduleLastRun,
} from '../../orchestrator/scheduler.js';
import { getProject, ProjectNotFoundError } from '../../projects/projectStore.js';
import { scheduleTriggerInputSchema } from '../../projects/schemas.js';
import { formatZodIssues } from '../validation.js';

// `scheduleTriggerInputSchema`, never the bare persisted `scheduleTriggerSchema`:
// this is a creation boundary, so an unparseable or already-past `runAt` must
// be refused here rather than persisted as a task that can never fire (or one
// that fires on the very next tick).
const postScheduleBody = z.object({
  trigger: scheduleTriggerInputSchema,
  resume: z.boolean().optional(),
});

// Deliberately its own literal-true schema, distinct from ApplyReviewInput /
// LoopLifecycleStartInput's `schedule` — a schedule trigger already IS the
// correct deferred response to high usage, so those two bypass this consent
// gate entirely rather than routing `acknowledgeRisks` through them.
const acceptRetrySuggestionBody = z.object({
  acknowledgeRisks: z.literal(true),
});

async function requireProject(app: FastifyInstance, id: string) {
  try {
    return await getProject(id);
  } catch (err) {
    if (err instanceof ProjectNotFoundError) throw app.httpErrors.notFound(err.message);
    throw err;
  }
}

function handleScheduleError(app: FastifyInstance, err: unknown): never {
  if (err instanceof OrchestratorError) throw app.httpErrors.createError(err.statusCode, err.message);
  throw err;
}

/**
 * The Task Scheduler (orchestrator/scheduler.ts): defer a project's next
 * Claude stage start to a later point instead of a human clicking Start, or
 * auto-advance firing immediately. Mounted under the existing `/api/projects`
 * prefix, next to `retentionRoutes` — same "one pending thing, preview +
 * create + cancel" shape.
 *
 * This is the standalone "schedule the currently pending/failed/rejected
 * stage" path, independent of a review decision — `applyReview`/`startLoop`
 * also accept an inline `schedule` trigger of their own (orchestrator.ts).
 */
export async function scheduleRoutes(app: FastifyInstance): Promise<void> {
  app.get('/:id/schedule', async (request) => {
    const { id } = request.params as { id: string };
    await requireProject(app, id);

    const [task, lastRun, suggestion] = await Promise.all([
      getScheduledTask(id),
      readScheduleLastRun(id),
      getRetryScheduleSuggestion(id),
    ]);

    // Purely informational: a live read of the matching usage window when the
    // active task is a reset trigger, so the UI can show "about 40 minutes
    // away" without polling /api/app/usage separately. Omitted whenever the
    // probe has nothing to say — the task's own fallbackAt is what actually
    // guarantees it fires, never this hint.
    let usageHint: { utilization: number | null; resetsAt: string | null } | undefined;
    if (task && (task.trigger.type === 'next_5h_reset' || task.trigger.type === 'next_weekly_reset')) {
      const usage = await getPlanUsage();
      const window = task.trigger.type === 'next_5h_reset' ? usage.fiveHour : usage.sevenDay;
      if (window) {
        usageHint = { utilization: window.utilization, resetsAt: window.resetsAt };
      }
    }

    return {
      enabled: config.schedulerEnabled,
      pollIntervalMs: config.schedulerPollIntervalMs,
      task,
      lastRun,
      suggestion,
      usageHint,
    };
  });

  /**
   * Append-only run history (orchestrator/scheduler.ts's `schedule/runs.jsonl`),
   * distinct from `GET /:id/schedule`'s single `lastRun` snapshot. `limit` is
   * clamped to [1, 100], mirroring `retention.ts`'s `keepLoops` query-param
   * pattern; any non-numeric or invalid value is ignored and falls back to
   * `readScheduleHistory`'s own default.
   */
  app.get('/:id/schedule/history', async (request) => {
    const { id } = request.params as { id: string };
    const { limit } = request.query as { limit?: string };
    await requireProject(app, id);

    const parsedLimit = limit !== undefined ? Number(limit) : undefined;
    const entries = await readScheduleHistory(id, {
      limit:
        parsedLimit !== undefined && Number.isFinite(parsedLimit)
          ? Math.min(Math.max(1, Math.trunc(parsedLimit)), 100)
          : undefined,
    });
    return { entries };
  });

  app.post('/:id/schedule', async (request, reply) => {
    const { id } = request.params as { id: string };
    // safeParse, not parse: a ZodError escaping the handler is a Fastify 500,
    // and a bad trigger is a client error.
    const parsed = postScheduleBody.safeParse(request.body);
    if (!parsed.success) throw app.httpErrors.badRequest(formatZodIssues(parsed.error));
    const body = parsed.data;
    await requireProject(app, id);

    const state = await loadState(id);
    if (!state) {
      throw app.httpErrors.conflict(`Project ${id} has no active loop; nothing to schedule.`);
    }

    try {
      const task = await createScheduledTask(id, state, body.trigger, { resume: body.resume });
      reply.code(201);
      return task;
    } catch (err) {
      handleScheduleError(app, err);
    }
  });

  app.delete('/:id/schedule', async (request) => {
    const { id } = request.params as { id: string };
    await requireProject(app, id);

    const cancelled = await cancelScheduledTask(id);
    if (!cancelled) throw app.httpErrors.notFound(`No scheduled task for project ${id}.`);
    return cancelled;
  });

  /**
   * Accepts a pending retry-schedule suggestion (orchestrator/scheduler.ts's
   * `maybeSuggestScheduledRetry`), creating a real `ScheduledTask` from its
   * trigger. Requires explicit `acknowledgeRisks: true` — the suggestion is
   * never auto-accepted. Re-validates the suggestion against the *current*
   * pipeline state before acting on it, exactly like `runDueTask` does for a
   * due scheduled task: if a human has since started/resumed the stage
   * manually or the review moved on, the suggestion is stale and is cleared
   * with a 409 rather than silently scheduling a retry for the wrong thing.
   */
  app.post('/:id/schedule/retry-suggestion/accept', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = acceptRetrySuggestionBody.parse(request.body);
    await requireProject(app, id);
    void body; // presence + literal(true) already enforced by the schema parse above

    const suggestion = await getRetryScheduleSuggestion(id);
    if (!suggestion) throw app.httpErrors.notFound(`No pending retry suggestion for project ${id}.`);

    const state = await loadState(id);
    const stillValid =
      state !== null &&
      state.currentLoopId === suggestion.loopId &&
      state.currentStage === suggestion.stage &&
      state.currentStatus === 'failed';

    if (!stillValid) {
      await clearRetryScheduleSuggestion(id);
      throw app.httpErrors.conflict(
        `Retry suggestion for ${suggestion.loopId}/${suggestion.stage} is no longer valid; it has been cleared.`,
      );
    }

    try {
      const task = await createScheduledTask(id, state, suggestion.trigger, { resume: true });
      await clearRetryScheduleSuggestion(id);
      reply.code(201);
      return task;
    } catch (err) {
      handleScheduleError(app, err);
    }
  });

  /** Dismisses a pending retry-schedule suggestion with no other side effect. */
  app.post('/:id/schedule/retry-suggestion/dismiss', async (request) => {
    const { id } = request.params as { id: string };
    await requireProject(app, id);

    const cleared = await clearRetryScheduleSuggestion(id);
    if (!cleared) throw app.httpErrors.notFound(`No pending retry suggestion for project ${id}.`);
    return cleared;
  });
}
