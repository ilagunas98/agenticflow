import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getPlanUsage } from '../../claude/planUsageService.js';
import { config } from '../../config.js';
import { loadState, OrchestratorError } from '../../orchestrator/orchestrator.js';
import {
  cancelScheduledTask,
  createScheduledTask,
  getScheduledTask,
  readScheduleLastRun,
} from '../../orchestrator/scheduler.js';
import { getProject, ProjectNotFoundError } from '../../projects/projectStore.js';
import { scheduleTriggerSchema } from '../../projects/schemas.js';

const postScheduleBody = z.object({
  trigger: scheduleTriggerSchema,
  resume: z.boolean().optional(),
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

    const [task, lastRun] = await Promise.all([getScheduledTask(id), readScheduleLastRun(id)]);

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
      usageHint,
    };
  });

  app.post('/:id/schedule', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = postScheduleBody.parse(request.body);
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
}
