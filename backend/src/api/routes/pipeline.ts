import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { readSpendLedger } from '../../claude/spendLedger.js';
import { config } from '../../config.js';
import {
  applyReview,
  completeStageStub,
  getAutoAdvancePolicy,
  getResumableInfo,
  loadState,
  OrchestratorError,
  readHistory,
  startLoop,
  startStage,
} from '../../orchestrator/orchestrator.js';
import { LoopLifecycleError } from '../../orchestrator/loopLifecycle.js';
import { scheduleTriggerSchema, stageSchema } from '../../projects/schemas.js';

/**
 * Either promote an existing ideation entry, or supply a fresh idea inline.
 * `schedule` is optional on both branches: when present, orchestrator.ts's
 * `startLoop` defers Planning's start (via the Task Scheduler) instead of
 * auto-advancing into it immediately. See orchestrator.ts's `startLoop`.
 */
const startLoopBody = z.union([
  z.object({ ideationEntryId: z.string().min(1), schedule: scheduleTriggerSchema.optional() }),
  z.object({
    title: z.string().min(1),
    ideaMarkdown: z.string().min(1),
    schedule: scheduleTriggerSchema.optional(),
  }),
]);

const completeStubBody = z.object({
  summary: z.string().min(1),
});

const startStageBody = z
  .object({ resume: z.boolean().default(false) })
  .default({ resume: false });

const reviewBody = z.object({
  status: z.enum(['approved', 'edited', 'rejected']),
  editedContent: z.string().optional(),
  notes: z.string().optional(),
  rewindTo: stageSchema.optional(),
  // Defer the next stage's start instead of auto-advancing immediately.
  // See orchestrator.ts's `ApplyReviewInput.schedule`.
  schedule: scheduleTriggerSchema.optional(),
});

function handlePipelineError(app: FastifyInstance, err: unknown): never {
  if (err instanceof OrchestratorError || err instanceof LoopLifecycleError) {
    throw app.httpErrors.createError(err.statusCode, err.message);
  }
  throw err;
}

export async function pipelineRoutes(app: FastifyInstance): Promise<void> {
  app.get('/:id/state', async (request, reply) => {
    const { id } = request.params as { id: string };
    const state = await loadState(id);
    const autoAdvance = getAutoAdvancePolicy().enabled;
    if (!state) {
      reply.code(404);
      return { state: null, history: [], resumable: { resumable: false }, spend: {}, autoAdvance };
    }
    const [history, resumable, spend] = await Promise.all([
      readHistory(id),
      getResumableInfo(id),
      readSpendLedger(id),
    ]);
    return { state, history, resumable, spend, autoAdvance };
  });

  app.post('/:id/loops', async (request, reply) => {
    const { id } = request.params as { id: string };
    const { schedule, ...loopInput } = startLoopBody.parse(request.body);
    try {
      const state = await startLoop(id, loopInput, schedule);
      reply.code(201);
      return state;
    } catch (err) {
      handlePipelineError(app, err);
    }
  });

  app.post('/:id/stage/start', async (request) => {
    const { id } = request.params as { id: string };
    const { resume } = startStageBody.parse(request.body ?? {});
    try {
      return await startStage(id, { maxConcurrent: config.maxConcurrentStageRuns, resume });
    } catch (err) {
      handlePipelineError(app, err);
    }
  });

  app.post('/:id/stage/complete-stub', async (request) => {
    const { id } = request.params as { id: string };
    const body = completeStubBody.parse(request.body);
    try {
      return await completeStageStub(id, body.summary);
    } catch (err) {
      handlePipelineError(app, err);
    }
  });

  app.post('/:id/stage/review', async (request) => {
    const { id } = request.params as { id: string };
    const body = reviewBody.parse(request.body);
    try {
      return await applyReview(id, body);
    } catch (err) {
      handlePipelineError(app, err);
    }
  });
}
