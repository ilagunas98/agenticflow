import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { evaluateHighUsage, getPlanUsage, type HighUsageBreach } from '../../claude/planUsageService.js';
import { readSpendLedger } from '../../claude/spendLedger.js';
import { readStageTokenEstimates } from '../../claude/tokenEstimates.js';
import { config } from '../../config.js';
import { getAutonomousModeState } from '../../orchestrator/autonomousMode.js';
import { getLoopModelState } from '../../orchestrator/loopModel.js';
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
import { isReviewGate, reviewOutcomeStage, type Stage } from '../../orchestrator/stateMachine.js';
import {
  loopModelAliasSchema,
  questionAnswerSchema,
  scheduleTriggerInputSchema,
  stageSchema,
  type PipelineState,
} from '../../projects/schemas.js';
import { formatZodIssues } from '../validation.js';

/**
 * Either promote an existing ideation entry, or supply a fresh idea inline.
 * `schedule` is optional on both branches: when present, orchestrator.ts's
 * `startLoop` defers Planning's start (via the Task Scheduler) instead of
 * auto-advancing into it immediately. See orchestrator.ts's `startLoop`.
 * `acknowledgeRisks` is likewise optional on both branches — Part C's proactive
 * usage gate (`checkHighUsage` below) reads it and it is always stripped out
 * before the rest of the body reaches `startLoop`, so it never leaks into
 * `LoopLifecycleStartInput`.
 */
const startLoopBody = z.union([
  z.object({
    ideationEntryId: z.string().min(1),
    schedule: scheduleTriggerInputSchema.optional(),
    acknowledgeRisks: z.boolean().optional(),
    // Loop-scoped opt-in for Autonomous Mode (orchestrator/autonomousMode.ts).
    // Passed straight through to startLoop's LoopLifecycleStartInput.
    autonomous: z.boolean().optional(),
    // Loop-scoped model picker (orchestrator/loopModel.ts). Passed straight
    // through to startLoop's LoopLifecycleStartInput. 'inherit' (or omitted)
    // means no explicit Options.model for any of this loop's stages.
    model: loopModelAliasSchema.optional(),
  }),
  z.object({
    title: z.string().min(1),
    ideaMarkdown: z.string().min(1),
    schedule: scheduleTriggerInputSchema.optional(),
    acknowledgeRisks: z.boolean().optional(),
    autonomous: z.boolean().optional(),
    model: loopModelAliasSchema.optional(),
  }),
]);

const completeStubBody = z.object({
  summary: z.string().min(1),
});

const startStageBody = z
  .object({ resume: z.boolean().default(false), acknowledgeRisks: z.boolean().optional() })
  .default({ resume: false });

const reviewBody = z.object({
  status: z.enum(['approved', 'edited', 'rejected']),
  editedContent: z.string().optional(),
  notes: z.string().optional(),
  rewindTo: stageSchema.optional(),
  // Defer the next stage's start instead of auto-advancing immediately.
  // See orchestrator.ts's `ApplyReviewInput.schedule`.
  schedule: scheduleTriggerInputSchema.optional(),
  // Part C's proactive usage gate — stripped out before the rest of the body
  // reaches `applyReview`, so it never leaks into `ApplyReviewInput`.
  acknowledgeRisks: z.boolean().optional(),
  // PLAN_REVIEW's reviewer answers to Planning's structured openQuestions.
  // See orchestrator.ts's `ApplyReviewInput.questionAnswers`.
  questionAnswers: z.array(questionAnswerSchema).optional(),
});

/**
 * safeParse + 400, rather than `.parse` and a Fastify 500 for a client's own
 * malformed body. It matters most for the `schedule` field these two bodies
 * carry: `scheduleTriggerInputSchema` refuses an unparseable or already-past
 * `runAt`, and that refusal is only useful if the caller is told which field
 * was wrong and why.
 */
function parseBody<T extends z.ZodType>(app: FastifyInstance, schema: T, body: unknown): z.infer<T> {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw app.httpErrors.badRequest(formatZodIssues(parsed.error));
  return parsed.data;
}

function handlePipelineError(app: FastifyInstance, err: unknown): never {
  if (err instanceof OrchestratorError || err instanceof LoopLifecycleError) {
    throw app.httpErrors.createError(err.statusCode, err.message);
  }
  throw err;
}

function describeBreaches(breaches: HighUsageBreach[]): string {
  return breaches
    .map(
      (b) =>
        `${b.window === 'five_hour' ? '5-hour' : '7-day'} window at ${b.utilizationPct}%${
          b.resetsAt ? ` (resets ${b.resetsAt})` : ''
        }`,
    )
    .join(', ');
}

/**
 * Which Claude stage a given route call is about to start, and (if Planning
 * recorded an estimate for it) how many tokens it's expected to cost. Only
 * AGENT_DESIGN, IMPLEMENTATION and BUGFIX are ever estimable — Planning has no
 * self-estimate (it's the stage that produces the estimates), so a plain
 * stage-start call currently sitting on PLANNING, or a review call whose
 * outcome stage is PLANNING or a review gate, resolves to `undefined`.
 *
 * For a review call, the "upcoming stage" is the *outcome* of the decision
 * being posted, not the current gate — `reviewOutcomeStage` (shared with
 * `applyReview`) computes exactly what stage a given status/rewindTo pair
 * lands on, so this can never drift from what actually happens next.
 */
async function resolveUpcomingStageEstimate(
  projectId: string,
  state: PipelineState,
  opts: { reviewStatus?: 'approved' | 'edited' | 'rejected'; rewindTo?: Stage } = {},
): Promise<{ stage: Stage; estimatedTokens: number } | undefined> {
  let targetStage: Stage;
  if (opts.reviewStatus) {
    if (!isReviewGate(state.currentStage)) return undefined;
    targetStage = reviewOutcomeStage(state.currentStage, opts.reviewStatus, opts.rewindTo);
  } else {
    targetStage = state.currentStage;
  }
  if (targetStage !== 'AGENT_DESIGN' && targetStage !== 'IMPLEMENTATION' && targetStage !== 'BUGFIX') {
    return undefined;
  }
  const estimates = await readStageTokenEstimates(projectId, state.currentLoopId);
  const match = estimates.find((e) => e.stage === targetStage);
  return match ? { stage: match.stage, estimatedTokens: match.estimatedTokens } : undefined;
}

/**
 * Proactive usage gate for the three routes that directly start Claude work
 * (`POST /:id/loops`, `/:id/stage/start`, `/:id/stage/review`). Runs and
 * replies BEFORE the route calls into the orchestrator, so a blocked request
 * leaves zero state changes — no ideation entry consumed, no review recorded,
 * no history appended — mirroring the existing preLoopSync/DELETE-project
 * "refuse before mutating" pattern. Deliberately lives at the route layer,
 * not inside startLoop/applyReview/startStage themselves: those orchestrator
 * functions are also reached from auto-advance, the scheduler, and boot
 * recovery, none of which have a synchronous human to show a 409 to.
 *
 * Inherits `USAGE_BANNER_ENABLED`'s existing kill switch implicitly, exactly
 * like Part B's `maybeSuggestScheduledRetry` — `getPlanUsage()` already
 * returns `available: false` (hence zero breaches) whenever that probe is off
 * or absent, so no separate kill switch is needed here.
 *
 * `estimate`, when resolved by `resolveUpcomingStageEstimate`, can lower the
 * bar: a stage Planning expects to be large enough (>= USAGE_LARGE_STAGE_
 * ESTIMATE_TOKENS) is checked against USAGE_ELEVATED_UTILIZATION_PCT instead
 * of USAGE_HIGH_UTILIZATION_PCT, since a big stage is more likely to run into
 * a rate limit mid-flight than a small one at the same utilization.
 */
async function checkHighUsage(
  reply: FastifyReply,
  acknowledgeRisks: boolean | undefined,
  estimate?: { stage: Stage; estimatedTokens: number },
): Promise<boolean> {
  if (acknowledgeRisks) return false;
  const usage = await getPlanUsage();
  const isLargeEstimate = !!estimate && estimate.estimatedTokens >= config.usageLargeStageEstimateTokens;
  const thresholdPct = isLargeEstimate ? config.usageElevatedUtilizationPct : config.usageHighUtilizationPct;
  const breaches = evaluateHighUsage(usage, thresholdPct);
  if (!breaches.length) return false;
  const estimateNote = estimate
    ? ` The upcoming stage (${estimate.stage}) is estimated at ~${estimate.estimatedTokens.toLocaleString()} tokens` +
      (isLargeEstimate
        ? `, which is large enough that the bar was lowered to ${thresholdPct}% (instead of the usual ${config.usageHighUtilizationPct}%) for this check.`
        : '.')
    : '';
  reply.code(409).send({
    error: 'high_usage_warning',
    message:
      `Plan usage is at or above ${thresholdPct}% (${describeBreaches(breaches)}).${estimateNote} ` +
      'Starting more Claude work now risks hitting the rate limit mid-run. Resubmit with ' +
      '"acknowledgeRisks": true to proceed anyway, or add a "schedule" trigger to defer this instead.',
    breaches,
    ...(estimate ? { estimatedTokens: estimate.estimatedTokens, estimatedStage: estimate.stage } : {}),
  });
  return true;
}

export async function pipelineRoutes(app: FastifyInstance): Promise<void> {
  app.get('/:id/state', async (request, reply) => {
    const { id } = request.params as { id: string };
    const state = await loadState(id);
    const autoAdvance = getAutoAdvancePolicy().enabled;
    if (!state) {
      reply.code(404);
      return {
        state: null,
        history: [],
        resumable: { resumable: false },
        spend: {},
        tokenEstimates: {},
        autoAdvance,
        autonomous: false,
        model: 'inherit',
      };
    }
    const [history, resumable, spend, stageEstimates, autonomousState, modelState] = await Promise.all([
      readHistory(id),
      getResumableInfo(id),
      readSpendLedger(id),
      readStageTokenEstimates(id, state.currentLoopId),
      state.currentLoopId ? getAutonomousModeState(id, state.currentLoopId) : Promise.resolve(undefined),
      state.currentLoopId ? getLoopModelState(id, state.currentLoopId) : Promise.resolve(undefined),
    ]);
    const tokenEstimates: Record<string, { estimatedTokens: number; rationale: string }> = {};
    for (const est of stageEstimates) {
      tokenEstimates[`${state.currentLoopId}:${est.stage}`] = {
        estimatedTokens: est.estimatedTokens,
        rationale: est.rationale,
      };
    }
    return {
      state,
      history,
      resumable,
      spend,
      tokenEstimates,
      autoAdvance,
      autonomous: autonomousState?.enabled ?? false,
      ...(autonomousState ? { autonomousUpdatedAt: autonomousState.updatedAt, autonomousUpdatedBy: autonomousState.updatedBy } : {}),
      model: modelState?.model ?? 'inherit',
      ...(modelState ? { modelUpdatedAt: modelState.updatedAt } : {}),
    };
  });

  app.post('/:id/loops', async (request, reply) => {
    const { id } = request.params as { id: string };
    const { schedule, acknowledgeRisks, ...loopInput } = parseBody(app, startLoopBody, request.body);
    // A `schedule` trigger is already the correct deferred response to high
    // usage, so it bypasses the check entirely rather than requiring a
    // redundant acknowledgeRisks alongside it.
    if (!schedule && (await checkHighUsage(reply, acknowledgeRisks))) return;
    try {
      const state = await startLoop(id, loopInput, schedule);
      reply.code(201);
      return state;
    } catch (err) {
      handlePipelineError(app, err);
    }
  });

  app.post('/:id/stage/start', async (request, reply) => {
    const { id } = request.params as { id: string };
    const { resume, acknowledgeRisks } = startStageBody.parse(request.body ?? {});
    const state = await loadState(id);
    const estimate = state ? await resolveUpcomingStageEstimate(id, state) : undefined;
    if (await checkHighUsage(reply, acknowledgeRisks, estimate)) return;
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

  app.post('/:id/stage/review', async (request, reply) => {
    const { id } = request.params as { id: string };
    const { acknowledgeRisks, ...reviewInput } = parseBody(app, reviewBody, request.body);
    if (!reviewInput.schedule) {
      const state = await loadState(id);
      const estimate = state
        ? await resolveUpcomingStageEstimate(id, state, {
            reviewStatus: reviewInput.status,
            rewindTo: reviewInput.rewindTo,
          })
        : undefined;
      if (await checkHighUsage(reply, acknowledgeRisks, estimate)) return;
    }
    try {
      return await applyReview(id, reviewInput);
    } catch (err) {
      handlePipelineError(app, err);
    }
  });
}
