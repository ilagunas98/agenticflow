import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { config } from '../../config.js';
import { planRetention, pruneProjectArtifacts, readRetentionLog } from '../../orchestrator/retention.js';
import { getProject, ProjectNotFoundError } from '../../projects/projectStore.js';

const pruneBody = z.object({ keepLoops: z.coerce.number().int().positive().optional() }).default({});

async function requireProject(app: FastifyInstance, id: string) {
  try {
    return await getProject(id);
  } catch (err) {
    if (err instanceof ProjectNotFoundError) throw app.httpErrors.notFound(err.message);
    throw err;
  }
}

/**
 * Loop-count-based artifact retention (orchestrator/retention.ts). Read-only
 * preview plus a manual "prune now" action; the automatic loop-close trigger
 * lives entirely in the orchestrator and has no route of its own.
 */
export async function retentionRoutes(app: FastifyInstance): Promise<void> {
  /** See what would be pruned before it is — planRetention is the same pure function the prune action calls. */
  app.get('/:id/retention', async (request) => {
    const { id } = request.params as { id: string };
    const { keepLoops } = request.query as { keepLoops?: string };
    await requireProject(app, id);
    const override = keepLoops !== undefined ? Number(keepLoops) : undefined;
    const plan = await planRetention(id, { keepLoops: override && Number.isFinite(override) ? override : undefined });
    const lastPrune = await readRetentionLog(id);
    return { enabled: config.retentionEnabled, keepLoops: plan.keepLoops, plan, lastPrune };
  });

  /** The explicit manual action — not gated behind a "stage running" check; pruning never touches the active (highest-numbered) loop. */
  app.post('/:id/retention/prune', async (request) => {
    const { id } = request.params as { id: string };
    const body = pruneBody.parse(request.body ?? {});
    await requireProject(app, id);
    return pruneProjectArtifacts(id, 'manual', { keepLoops: body.keepLoops });
  });
}
