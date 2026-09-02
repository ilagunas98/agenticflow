import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { eventBus } from '../../events/bus.js';
import { loadState } from '../../orchestrator/orchestrator.js';
import { setAutonomousMode } from '../../orchestrator/autonomousMode.js';
import { getProject, ProjectNotFoundError } from '../../projects/projectStore.js';
import { formatZodIssues } from '../validation.js';

const putAutonomousBody = z.object({
  enabled: z.boolean(),
});

async function requireProject(app: FastifyInstance, id: string) {
  try {
    return await getProject(id);
  } catch (err) {
    if (err instanceof ProjectNotFoundError) throw app.httpErrors.notFound(err.message);
    throw err;
  }
}

/**
 * Autonomous Mode's human-facing toggle (orchestrator/autonomousMode.ts).
 * A standalone route file, mirroring `schedule.ts`/`retention.ts` — a small,
 * self-contained feature gets its own file rather than growing
 * `pipeline.ts` further. Mounted under the existing `/api/projects` prefix
 * alongside those two.
 */
export async function autonomousRoutes(app: FastifyInstance): Promise<void> {
  app.put('/:id/autonomous', async (request) => {
    const { id } = request.params as { id: string };
    // safeParse, not parse: a ZodError escaping the handler is a Fastify 500,
    // and a malformed body is a client error.
    const parsed = putAutonomousBody.safeParse(request.body);
    if (!parsed.success) throw app.httpErrors.badRequest(formatZodIssues(parsed.error));
    const { enabled } = parsed.data;

    await requireProject(app, id);

    const state = await loadState(id);
    if (!state || !state.currentLoopId) {
      throw app.httpErrors.notFound(`Project ${id} has no active loop; Autonomous Mode is loop-scoped.`);
    }

    const autonomousState = await setAutonomousMode(id, state.currentLoopId, enabled, 'human');

    eventBus.publish({
      type: 'autonomous_mode_changed',
      projectId: id,
      loopId: state.currentLoopId,
      data: { enabled: autonomousState.enabled, updatedBy: autonomousState.updatedBy },
    });

    return autonomousState;
  });
}
