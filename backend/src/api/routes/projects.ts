import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { loopStartBlockedReason } from '../../orchestrator/loopLifecycle.js';
import { loadState } from '../../orchestrator/pipelineStore.js';
import {
  createProject,
  getProject,
  listProjects,
  ProjectAlreadyExistsError,
  ProjectNotFoundError,
} from '../../projects/projectStore.js';
import type { Project } from '../../projects/schemas.js';

const createProjectBody = z.object({
  name: z.string().min(1),
  description: z.string().min(1),
  techStack: z.string().optional(),
});

/**
 * A project plus its live pipeline status. `project.json` deliberately doesn't
 * store `currentStatus` — history.jsonl/state.json is the source of truth for
 * that, and duplicating it would give us two copies to drift apart — so the
 * dashboard's "which projects need me / which are free" view is composed here
 * at read time instead.
 */
async function summarize(project: Project) {
  const state = await loadState(project.id);
  const blockedReason = loopStartBlockedReason(project.id, state);
  return {
    ...project,
    currentStatus: state?.currentStatus ?? null,
    currentLoopId: state?.currentLoopId ?? null,
    awaitingReview: state?.currentStatus === 'awaiting_review',
    isRunning: state?.currentStatus === 'running',
    hasFailed: state?.currentStatus === 'failed' || state?.currentStatus === 'failed_interrupted',
    /** Free to take a new feature request right now. */
    canStartLoop: blockedReason === undefined,
    blockedReason,
  };
}

export async function projectsRoutes(app: FastifyInstance): Promise<void> {
  app.get('/', async () => {
    const projects = await listProjects();
    return Promise.all(projects.map(summarize));
  });

  app.post('/', async (request, reply) => {
    const body = createProjectBody.parse(request.body);
    try {
      const project = await createProject(body);
      reply.code(201);
      return project;
    } catch (err) {
      if (err instanceof ProjectAlreadyExistsError) {
        throw app.httpErrors.conflict(err.message);
      }
      throw err;
    }
  });

  app.get('/:id', async (request) => {
    const { id } = request.params as { id: string };
    try {
      return await getProject(id);
    } catch (err) {
      if (err instanceof ProjectNotFoundError) {
        throw app.httpErrors.notFound(err.message);
      }
      throw err;
    }
  });
}
