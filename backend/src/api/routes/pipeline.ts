import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { config } from '../../config.js';
import {
  applyReview,
  completeStageStub,
  loadState,
  OrchestratorError,
  readHistory,
  startLoop,
  startStage,
} from '../../orchestrator/orchestrator.js';
import { stageSchema } from '../../projects/schemas.js';

const startLoopBody = z.object({
  title: z.string().min(1),
  ideaMarkdown: z.string().min(1),
});

const completeStubBody = z.object({
  summary: z.string().min(1),
});

const reviewBody = z.object({
  status: z.enum(['approved', 'edited', 'rejected']),
  editedContent: z.string().optional(),
  notes: z.string().optional(),
  rewindTo: stageSchema.optional(),
});

function handleOrchestratorError(app: FastifyInstance, err: unknown): never {
  if (err instanceof OrchestratorError) {
    throw app.httpErrors.createError(err.statusCode, err.message);
  }
  throw err;
}

export async function pipelineRoutes(app: FastifyInstance): Promise<void> {
  app.get('/:id/state', async (request, reply) => {
    const { id } = request.params as { id: string };
    const state = await loadState(id);
    if (!state) {
      reply.code(404);
      return { state: null, history: [] };
    }
    const history = await readHistory(id);
    return { state, history };
  });

  app.post('/:id/loops', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = startLoopBody.parse(request.body);
    try {
      const state = await startLoop(id, body);
      reply.code(201);
      return state;
    } catch (err) {
      handleOrchestratorError(app, err);
    }
  });

  app.post('/:id/stage/start', async (request) => {
    const { id } = request.params as { id: string };
    try {
      return await startStage(id, { maxConcurrent: config.maxConcurrentStageRuns });
    } catch (err) {
      handleOrchestratorError(app, err);
    }
  });

  app.post('/:id/stage/complete-stub', async (request) => {
    const { id } = request.params as { id: string };
    const body = completeStubBody.parse(request.body);
    try {
      return await completeStageStub(id, body.summary);
    } catch (err) {
      handleOrchestratorError(app, err);
    }
  });

  app.post('/:id/stage/review', async (request) => {
    const { id } = request.params as { id: string };
    const body = reviewBody.parse(request.body);
    try {
      return await applyReview(id, body);
    } catch (err) {
      handleOrchestratorError(app, err);
    }
  });
}
