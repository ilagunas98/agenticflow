import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import { ClaudeQueryFailedError, StageSubmissionMissingError } from '../claude/client.js';
import { getSession } from '../claude/sessionIndex.js';
import { recordSpend } from '../claude/spendLedger.js';
import type { TokenUsage } from '../claude/tokenUsage.js';
import { eventBus } from '../events/bus.js';
import { hardResetTo } from '../git/gitClient.js';
import * as paths from '../projects/paths.js';
import { projectExists } from '../projects/projectStore.js';
import {
  type PipelineState,
  type ReviewDecision,
  type ScheduleTrigger,
} from '../projects/schemas.js';
import { logger } from '../utils/logger.js';
import { readFrontmatterDoc, writeFrontmatterDoc } from '../utils/markdown.js';
import { triggerRepoMapRefresh } from '../claude/repoMapGenerator.js';
import { triggerSuggestionScan } from '../watcher/suggestionGenerator.js';
import { promoteAgentTeam, PromotionError } from './agentTeamPromotion.js';
import {
  finalizeLoop,
  startLoop as startLoopInner,
  type StartLoopInput as LoopLifecycleStartInput,
} from './loopLifecycle.js';
import {
  appendHistory,
  loadState,
  pathExists,
  readHistory,
  rebuildStateFromHistory,
  saveState,
} from './pipelineStore.js';
import { triggerMirrorSync } from './mirrorSync.js';
import { triggerRemotePush } from './remoteSync.js';
import { triggerRetentionPrune } from './retention.js';
import { checkStrayWrites, noteStageBaseline } from './strayWriteGuard.js';
import {
  createScheduledTask,
  maybeSuggestScheduledRetry,
  registerStageStarter,
} from './scheduler.js';
import {
  canTransition,
  isClaudeStage,
  isReviewGate,
  NEXT_STAGE,
  REVIEW_GATES,
  type Stage,
} from './stateMachine.js';
import { OrchestratorError } from './errors.js';

// Persistence lives in pipelineStore.ts (so loopLifecycle can share it without a
// circular import); these stay exported from here since that is where the rest of
// the app has always imported them from.
export { loadState, readHistory, rebuildStateFromHistory };
export { canStartLoop, type StartLoopInput } from './loopLifecycle.js';

// `OrchestratorError` itself now lives in ./errors.js — split out so
// scheduler.ts can throw/catch it without importing this file (which imports
// scheduler.ts, for the DI seam below). Re-exported here for backward
// compatibility since every existing caller imports it from this module.
export { OrchestratorError };

export interface StageRunContext {
  projectId: string;
  loopId: string;
  stage: Stage;
  /** Reviewer notes from a prior rejection of this same stage, if any. */
  rejectionNotes?: string;
  /**
   * When resuming an interrupted run, the SDK session id to continue. Handlers
   * pass this as `resume: <id>` — never `continue: true`, which resolves
   * ambiguously across the loops/stages that share the same `cwd`.
   */
  resumeSessionId?: string;
}

export interface StageRunResult {
  summary: string;
  costUsd?: number;
  /** Token counts for the run, accumulated into the spend ledger alongside cost. */
  tokens?: TokenUsage;
}

export interface StageHandler {
  run(ctx: StageRunContext): Promise<StageRunResult>;
}

const stageHandlers = new Map<Stage, StageHandler>();

export function registerStageHandler(stage: Stage, handler: StageHandler): void {
  stageHandlers.set(stage, handler);
}

// --- Auto-advance: chaining stages without a human clicking Start each time ---

export interface AutoAdvancePolicy {
  enabled: boolean;
  maxConcurrent: number;
}

/**
 * Off unless something configures it, matching `registerStageHandler` and
 * `registerSuggestionGenerator`: only the real server (index.ts) turns it on, so
 * tests get the deterministic manual path unless they opt in explicitly.
 */
let autoAdvancePolicy: AutoAdvancePolicy = { enabled: false, maxConcurrent: 1 };

export function configureAutoAdvance(policy: AutoAdvancePolicy): void {
  autoAdvancePolicy = policy;
}

export function getAutoAdvancePolicy(): AutoAdvancePolicy {
  return autoAdvancePolicy;
}

/**
 * Chains straight into the next Claude stage after a human decision has left the
 * pipeline sitting on one. The triggers are exactly the two places a human says
 * "go": a review decision (approved, edited, *or* rejected — a rejection with
 * notes is still an instruction to redo the stage) and starting a loop.
 *
 * Everything else still stops and waits, which is the point: a review gate is
 * reached by `completeStage`, never by this, so no gate is ever auto-approved,
 * and a finished loop parks on IDEATION rather than auto-picking the next idea.
 *
 * Fire-and-forget by design. The review decision is already persisted by the time
 * this runs, so a failure to start must
 * surface as an event and leave the stage `pending` for a human — never fail the
 * review call that triggered it, and never mark the stage failed when it hasn't run.
 */
function scheduleAutoAdvance(
  projectId: string,
  state: PipelineState,
  trigger: string,
  opts: { resumeIfAvailable?: boolean } = {},
): void {
  if (!autoAdvancePolicy.enabled) return;
  if (!isClaudeStage(state.currentStage)) return;
  if (!canTransition(state.currentStatus, 'start')) return;

  const { currentStage: stage, currentLoopId: loopId } = state;
  void (async () => {
    try {
      // The project may have been deleted since the review decision landed.
      // Bail quietly rather than publishing a 404 error event about a project
      // that no longer exists.
      if (!(await projectExists(projectId))) return;
      await startStage(projectId, {
        maxConcurrent: autoAdvancePolicy.maxConcurrent,
        resumeIfAvailable: opts.resumeIfAvailable,
      });
      logger.info({ projectId, loopId, stage, trigger }, 'auto-advanced into stage');
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      eventBus.publish({
        type: 'error',
        projectId,
        loopId,
        stage,
        data: { reason: `Auto-advance into ${stage} failed: ${reason}`, autoAdvance: true },
      });
      logger.warn({ projectId, loopId, stage, trigger, reason }, 'auto-advance could not start stage');
    }
  })();
}

/**
 * `startLoop` + auto-advance. Promoting an ideation entry is itself a "go"
 * signal, so the chain starts at Planning rather than making the human click
 * Start once at the front of an otherwise automatic pipeline.
 *
 * An optional `schedule` trigger replaces the immediate auto-advance with a
 * deferred one: the loop still starts (ideation entry consumed, state parked
 * on PLANNING/pending) synchronously as always — only *when Planning
 * actually starts* changes.
 */
export async function startLoop(
  projectId: string,
  input: LoopLifecycleStartInput,
  schedule?: ScheduleTrigger,
): Promise<PipelineState> {
  const state = await startLoopInner(projectId, input);
  if (schedule) {
    await createScheduledTask(projectId, state, schedule);
  } else {
    scheduleAutoAdvance(projectId, state, 'loop started');
  }
  return state;
}

// --- Concurrency cap on simultaneous "big stage" runs, across all projects ---
let activeRuns = 0;
const waitQueue: Array<() => void> = [];

async function acquireRunSlot(maxConcurrent: number): Promise<() => void> {
  if (activeRuns < maxConcurrent) {
    activeRuns += 1;
    return () => releaseRunSlot();
  }
  await new Promise<void>((resolve) => waitQueue.push(resolve));
  activeRuns += 1;
  return () => releaseRunSlot();
}

function releaseRunSlot(): void {
  activeRuns -= 1;
  const next = waitQueue.shift();
  if (next) next();
}

/**
 * Boot-time recovery: any project whose persisted state is `running` had its
 * Claude subprocess killed along with our own process. We never silently
 * resume — reclassify to `failed_interrupted` and let a human trigger Resume.
 */
export async function recoverProject(projectId: string): Promise<PipelineState | null> {
  let state = await loadState(projectId);
  if (!state) return null;

  if (state.currentStatus === 'running') {
    state = { ...state, currentStatus: 'failed_interrupted', updatedAt: new Date().toISOString() };
    await saveState(state);
    await appendHistory(projectId, {
      loopId: state.currentLoopId,
      fromStage: state.currentStage,
      toStage: state.currentStage,
      status: 'failed_interrupted',
      actor: 'system',
      note: 'Reclassified on server boot: stage was running when the process last stopped.',
    });
    logger.warn({ projectId, stage: state.currentStage }, 'recovered project as failed_interrupted');
  }
  return state;
}

export async function recoverAll(projectIds: string[]): Promise<void> {
  for (const id of projectIds) {
    await recoverProject(id);
  }
}

export interface StartStageOptions {
  maxConcurrent: number;
  /**
   * Continue the stage's previous SDK session instead of starting fresh. Only
   * meaningful for a `failed`/`failed_interrupted` stage that got far enough to
   * record a session id.
   */
  resume?: boolean;
  /**
   * Resume the stage's previous SDK session *if one exists*, cold-starting
   * silently when it doesn't. Distinct from `resume`, which is the human Resume
   * button and must keep erroring on a missing session so the operator is told
   * why. Used by the rejection-retry path, where resuming is an optimisation and
   * a missing session is unremarkable.
   */
  resumeIfAvailable?: boolean;
}

export interface ResumableInfo {
  resumable: boolean;
  sdkSessionId?: string;
  reason?: string;
}

/** What the GUI's Resume button needs to know before offering itself. */
export async function getResumableInfo(projectId: string): Promise<ResumableInfo> {
  const state = await loadState(projectId);
  if (!state) return { resumable: false, reason: 'No active loop.' };
  if (state.currentStatus !== 'failed' && state.currentStatus !== 'failed_interrupted') {
    return { resumable: false, reason: `Stage status is ${state.currentStatus}, not a failed state.` };
  }
  const session = await getSession(projectId, state.currentLoopId, state.currentStage);
  if (!session) {
    return { resumable: false, reason: 'No recorded SDK session for this stage; start it fresh instead.' };
  }
  return { resumable: true, sdkSessionId: session.sdkSessionId };
}

/**
 * Starts the current startable Claude stage. The registered handler runs
 * asynchronously and calls back into completeStage/failStage. If no handler is
 * registered for the stage, it transitions to `running` and stays there for a
 * test to resolve via `completeStageStub`.
 */
export async function startStage(
  projectId: string,
  opts: StartStageOptions,
): Promise<PipelineState> {
  const state = await loadState(projectId);
  if (!state) throw new OrchestratorError(`Project ${projectId} has no active loop. Start a loop first.`, 404);
  if (!isClaudeStage(state.currentStage)) {
    throw new OrchestratorError(
      `Current stage ${state.currentStage} is not a startable Claude stage.`,
    );
  }
  if (!canTransition(state.currentStatus, 'start')) {
    throw new OrchestratorError(
      `Stage ${state.currentStage} cannot be started from status ${state.currentStatus}.`,
    );
  }

  let resumeSessionId: string | undefined;
  if (opts.resume || opts.resumeIfAvailable) {
    const session = await getSession(projectId, state.currentLoopId, state.currentStage);
    if (!session && opts.resume) {
      throw new OrchestratorError(
        `No recorded SDK session for ${state.currentLoopId}/${state.currentStage}; start it fresh instead of resuming.`,
      );
    }
    resumeSessionId = session?.sdkSessionId;
  }

  const rejectionNotes = await readRejectionNotes(projectId, state.currentLoopId, state.currentStage);

  const running: PipelineState = {
    ...state,
    currentStatus: 'running',
    activeSdkSessionRef: { loopId: state.currentLoopId, stage: state.currentStage },
    updatedAt: new Date().toISOString(),
  };
  await saveState(running);
  await appendHistory(projectId, {
    loopId: state.currentLoopId,
    fromStage: state.currentStage,
    toStage: state.currentStage,
    status: 'running',
    actor: 'system',
    note: resumeSessionId
      ? `Resuming SDK session ${resumeSessionId}`
      : rejectionNotes
        ? 'Retrying after rejection'
        : undefined,
  });
  eventBus.publish({
    type: 'stage_started',
    projectId,
    loopId: state.currentLoopId,
    stage: state.currentStage,
    data: { resumed: Boolean(resumeSessionId) },
  });

  const handler = stageHandlers.get(state.currentStage);
  if (!handler) {
    logger.info(
      { projectId, stage: state.currentStage },
      'no real handler registered for this stage yet; left running for manual/stub completion',
    );
    return running;
  }

  const stage = state.currentStage;
  const loopId = state.currentLoopId;
  const release = await acquireRunSlot(opts.maxConcurrent);
  // What was already dirty in the checkout the server runs from, so the
  // post-stage check can tell this stage's stray writes from the operator's own
  // in-progress work and only ever report the former.
  await noteStageBaseline(projectId);
  void (async () => {
    try {
      const result = await handler.run({ projectId, loopId, stage, rejectionNotes, resumeSessionId });
      if (result.costUsd !== undefined) {
        await noteSpend(projectId, loopId, stage, result.costUsd, result.tokens);
      }
      await completeStage(projectId, result.summary);
    } catch (err) {
      // A failed run still cost money. Bill it before recording the failure, so
      // the ledger reflects what was actually spent rather than only what
      // succeeded — otherwise a stage that dies at `error_max_turns` reports $0.
      if (
        (err instanceof ClaudeQueryFailedError || err instanceof StageSubmissionMissingError) &&
        err.costUsd !== undefined
      ) {
        await noteSpend(projectId, loopId, stage, err.costUsd, err.tokens).catch((e) => {
          logger.warn({ projectId, loopId, stage, err: e }, 'failed to record spend for failed run');
        });
      }
      await failStage(projectId, err instanceof Error ? err.message : String(err));
      if (err instanceof StageSubmissionMissingError) {
        await maybeSuggestScheduledRetry(projectId, loopId, stage).catch((e) => {
          logger.warn(
            { projectId, loopId, stage, err: e },
            'failed to evaluate retry-suggestion after stage failure',
          );
        });
      }
    } finally {
      release();
    }
  })();

  return running;
}

// Wires the DI seam scheduler.ts declares: unlike the other `register*` calls
// in this codebase (which exist purely so tests can opt in), there is only
// one real stage-starter implementation, so this is unconditional — pure
// cycle-breaking, not a test seam.
registerStageStarter(startStage);

async function noteSpend(
  projectId: string,
  loopId: string,
  stage: Stage,
  costUsd: number,
  tokens?: TokenUsage,
): Promise<void> {
  const record = await recordSpend(projectId, loopId, stage, costUsd, tokens);
  logger.info(
    { projectId, loopId, stage, spentUsd: record.costUsd, runs: record.runs, ...tokens },
    'stage spend recorded',
  );
}

/**
 * Stages whose rejection retry may resume the rejected session rather than
 * cold-starting. Resuming skips re-sending the artifact and re-surveying the
 * repo, which is the expensive half of a reject/redo cycle.
 *
 * IMPLEMENTATION is deliberately absent, and this is a correctness constraint
 * rather than a preference: an IMPLEMENTATION_REVIEW rejection calls
 * `revertImplementationCode`, which hard-resets `code/` back to the pre-stage
 * sha *before* the retry starts. A resumed transcript would assert the existence
 * of files git has just deleted, so the model would reason from a world that no
 * longer exists. BUGFIX is absent because no review gate follows it.
 */
const RESUMABLE_REJECTION_RETRIES: ReadonlySet<Stage> = new Set<Stage>(['PLANNING', 'AGENT_DESIGN']);

async function readRejectionNotes(
  projectId: string,
  loopId: string,
  stage: Stage,
): Promise<string | undefined> {
  const reviewPathByStage: Partial<Record<Stage, string>> = {
    PLANNING: paths.planReviewPath(projectId, loopId),
    AGENT_DESIGN: paths.agentTeamReviewPath(projectId, loopId),
    IMPLEMENTATION: paths.implementationReviewPath(projectId, loopId),
  };
  const reviewPath = reviewPathByStage[stage];
  if (!reviewPath || !(await pathExists(reviewPath))) return undefined;
  const raw = await fs.readFile(reviewPath, 'utf8');
  const parsed = JSON.parse(raw) as ReviewDecision;
  return parsed.status === 'rejected' ? parsed.notes : undefined;
}

export async function completeStage(projectId: string, summary: string): Promise<PipelineState> {
  const state = await loadState(projectId);
  if (!state) throw new OrchestratorError(`Project ${projectId} has no active loop.`, 404);
  if (!canTransition(state.currentStatus, 'complete')) {
    throw new OrchestratorError(`Stage ${state.currentStage} is not running; cannot complete.`);
  }

  const completedStage = state.currentStage;
  const next = NEXT_STAGE[completedStage];
  const loopComplete = next === 'LOOP_COMPLETE';
  const nextStage: Stage = loopComplete ? 'IDEATION' : next;
  const nextStatus = loopComplete ? 'pending' : isReviewGate(nextStage) ? 'awaiting_review' : 'pending';

  const updated: PipelineState = {
    ...state,
    currentStage: nextStage,
    currentStatus: nextStatus,
    activeSdkSessionRef: undefined,
    updatedAt: new Date().toISOString(),
  };
  await saveState(updated);
  await appendHistory(projectId, {
    loopId: state.currentLoopId,
    fromStage: completedStage,
    toStage: nextStage,
    status: nextStatus,
    actor: 'claude',
    note: summary,
  });

  // Awaited, and ahead of every trigger below: `triggerMirrorSync` reads this
  // same tree and silently skips it when dirty, so the report has to exist
  // before that decision rather than race it.
  await checkStrayWrites(projectId, state.currentLoopId, completedStage);

  if (loopComplete) {
    const loopSummary = await finalizeLoop(projectId, state.currentLoopId);
    eventBus.publish({
      type: 'loop_completed',
      projectId,
      loopId: state.currentLoopId,
      data: loopSummary,
    });
    // Loop completion is the first point at which code/ history is stable: an
    // IMPLEMENTATION_REVIEW rejection hard-resets code/, so pushing any earlier
    // in the loop risks publishing commits that a later rejection then discards.
    triggerRemotePush(projectId, 'loop_completed');
    // Then bring this checkout into step with what that push published (and
    // publish anything committed here it hasn't seen). Ordered after the push
    // deliberately: the dev copy is the side that just produced work, so it
    // publishes first and this repo fast-forwards onto it.
    triggerMirrorSync(projectId);
    // Loop-count-based artifact retention: same trigger point, unrelated
    // subtree (loops/ + claude-sessions/), so ordering relative to the two
    // git-touching triggers above is not load-bearing.
    triggerRetentionPrune(projectId, 'loop_completed');
  }

  eventBus.publish({
    type: nextStatus === 'awaiting_review' ? 'review_required' : 'stage_completed',
    projectId,
    loopId: state.currentLoopId,
    stage: nextStage,
    data: { summary },
  });

  // Both stages that actually change code feed the ideation inbox for the next
  // loop. Fire-and-forget: speculative work must never stall the pipeline.
  if (config.suggestionsEnabled && (completedStage === 'IMPLEMENTATION' || completedStage === 'BUGFIX')) {
    triggerSuggestionScan(projectId);
  }

  // The orientation map every stage prompt starts from. Same trigger points and
  // the same fire-and-forget contract — it makes the *next* loop's stages
  // cheaper, so nothing may ever wait on it.
  if (completedStage === 'IMPLEMENTATION' || completedStage === 'BUGFIX') {
    triggerRepoMapRefresh(projectId);
  }

  return updated;
}

/** Dev/testing endpoint: manually complete a `running` stage with no real handler wired yet. */
export async function completeStageStub(projectId: string, summary: string): Promise<PipelineState> {
  const state = await loadState(projectId);
  if (!state) throw new OrchestratorError(`Project ${projectId} has no active loop.`, 404);
  if (stageHandlers.has(state.currentStage)) {
    throw new OrchestratorError(
      `Stage ${state.currentStage} has a real handler registered; use the normal flow instead of stub-completion.`,
    );
  }
  return completeStage(projectId, summary);
}

export async function failStage(projectId: string, reason: string): Promise<PipelineState> {
  const state = await loadState(projectId);
  if (!state) throw new OrchestratorError(`Project ${projectId} has no active loop.`, 404);

  const updated: PipelineState = {
    ...state,
    currentStatus: 'failed',
    activeSdkSessionRef: undefined,
    updatedAt: new Date().toISOString(),
  };
  await saveState(updated);
  await appendHistory(projectId, {
    loopId: state.currentLoopId,
    fromStage: state.currentStage,
    toStage: state.currentStage,
    status: 'failed',
    actor: 'system',
    note: reason,
  });
  eventBus.publish({
    type: 'error',
    projectId,
    loopId: state.currentLoopId,
    stage: state.currentStage,
    data: { reason },
  });
  logger.error({ projectId, stage: state.currentStage, reason }, 'stage failed');
  return updated;
}

export interface ApplyReviewInput {
  status: ReviewDecision['status'];
  editedContent?: string;
  notes?: string;
  rewindTo?: Stage;
  /** Defer the next stage's start instead of auto-advancing into it immediately. */
  schedule?: ScheduleTrigger;
}

const REVIEW_JSON_PATH: Partial<Record<Stage, (projectId: string, loopId: string) => string>> = {
  PLAN_REVIEW: paths.planReviewPath,
  AGENT_DESIGN_REVIEW: paths.agentTeamReviewPath,
  IMPLEMENTATION_REVIEW: paths.implementationReviewPath,
};

/** Maps a review-gate stage back to the Claude stage that produced it, for redo/rejection. */
const REVIEW_GATE_SOURCE: Partial<Record<Stage, Stage>> = {
  PLAN_REVIEW: 'PLANNING',
  AGENT_DESIGN_REVIEW: 'AGENT_DESIGN',
  IMPLEMENTATION_REVIEW: 'IMPLEMENTATION',
};

export async function applyReview(projectId: string, input: ApplyReviewInput): Promise<PipelineState> {
  const state = await loadState(projectId);
  if (!state) throw new OrchestratorError(`Project ${projectId} has no active loop.`, 404);
  if (!isReviewGate(state.currentStage)) {
    throw new OrchestratorError(`Stage ${state.currentStage} is not a review gate.`);
  }
  if (!canTransition(state.currentStatus, 'review')) {
    throw new OrchestratorError(
      `Stage ${state.currentStage} is not awaiting review (status: ${state.currentStatus}).`,
    );
  }

  const gateStage = state.currentStage;
  const decision: ReviewDecision = {
    status: input.status,
    editedContent: input.editedContent,
    notes: input.notes,
    rewindTo: input.rewindTo,
    decidedAt: new Date().toISOString(),
    decidedBy: 'local-user',
  };

  const reviewJsonPathFn = REVIEW_JSON_PATH[gateStage];
  if (reviewJsonPathFn) {
    // The stage's own directory is normally created by its submission tool, but a
    // gate can be reached without that having happened (a stub completion, or a
    // stage whose tool wrote elsewhere) — a review decision must still record.
    const reviewJsonPath = reviewJsonPathFn(projectId, state.currentLoopId);
    await fs.mkdir(path.dirname(reviewJsonPath), { recursive: true });
    await fs.writeFile(reviewJsonPath, JSON.stringify(decision, null, 2), 'utf8');
  }

  if (input.status === 'edited' && input.editedContent !== undefined) {
    await applyEditedArtifact(projectId, state.currentLoopId, gateStage, input.editedContent);
  }

  let nextStage: Stage;
  let nextStatus: PipelineState['currentStatus'];
  if (input.status === 'rejected') {
    if (gateStage === 'IMPLEMENTATION_REVIEW') {
      await revertImplementationCode(projectId, state.currentLoopId);
    }
    nextStage = input.rewindTo ?? REVIEW_GATE_SOURCE[gateStage] ?? gateStage;
    nextStatus = 'pending';
  } else {
    // 'approved' or 'edited'
    if (gateStage === 'AGENT_DESIGN_REVIEW') {
      // Blocks the transition (throws) rather than silently entering IMPLEMENTATION
      // with a half-updated team — see agentTeamPromotion.ts.
      try {
        await promoteAgentTeam(projectId, state.currentLoopId);
      } catch (err) {
        if (err instanceof PromotionError) {
          throw new OrchestratorError(err.message, 500);
        }
        throw err;
      }
    }
    nextStage = REVIEW_GATES[gateStage] ?? gateStage;
    nextStatus = 'pending';
  }

  const updated: PipelineState = {
    ...state,
    currentStage: nextStage,
    currentStatus: nextStatus,
    updatedAt: new Date().toISOString(),
  };
  await saveState(updated);
  await appendHistory(projectId, {
    loopId: state.currentLoopId,
    fromStage: gateStage,
    toStage: nextStage,
    status: nextStatus,
    actor: 'human',
    note: input.notes ?? `Review decision: ${input.status}`,
  });

  eventBus.publish({
    type: 'stage_completed',
    projectId,
    loopId: state.currentLoopId,
    stage: nextStage,
    data: { reviewDecision: input.status },
  });

  // A rejection that redoes the *same* stage can continue that stage's session:
  // the artifact and the repo context are already in it, so the retry only needs
  // the reviewer's feedback. A `rewindTo` moves to a different stage, whose
  // recorded session belongs to an unrelated earlier run — never resume that.
  const resumeIfAvailable =
    input.status === 'rejected' &&
    !input.rewindTo &&
    RESUMABLE_REJECTION_RETRIES.has(nextStage);

  // Everything above this point (review.json, the edited-artifact merge, the
  // code/ revert on an IMPLEMENTATION_REVIEW rejection, agent-team promotion
  // on approval) is synchronous and unconditional — a schedule only ever
  // defers the *next stage's start*, never any of the review decision's own
  // side effects.
  if (input.schedule) {
    await createScheduledTask(projectId, updated, input.schedule, { resumeIfAvailable });
  } else {
    scheduleAutoAdvance(projectId, updated, `${gateStage} ${input.status}`, { resumeIfAvailable });
  }

  return updated;
}

/**
 * Writes a reviewer's edited text back over the gate's artifact. Only PLAN_REVIEW
 * has a single-document artifact in this plain replace-the-text sense:
 * AGENT_DESIGN_REVIEW's artifact is a set of files (edited per-file via
 * `PUT /loops/:loopId/agent-team/:name` before approval) and IMPLEMENTATION_REVIEW's
 * is a diff of real code, neither of which fits "replace this one file's text".
 *
 * The reviewer edits the plan *body*; the frontmatter Planning submitted
 * (summary/risks/openQuestions) is preserved rather than clobbered, since the
 * review UI never showed it to them to edit in the first place.
 */
async function applyEditedArtifact(
  projectId: string,
  loopId: string,
  gateStage: Stage,
  editedContent: string,
): Promise<void> {
  if (gateStage !== 'PLAN_REVIEW') return;

  const planPath = paths.planMdPath(projectId, loopId);
  let frontmatter: Record<string, unknown> = {};
  if (await pathExists(planPath)) {
    frontmatter = readFrontmatterDoc<Record<string, unknown>>(await fs.readFile(planPath, 'utf8')).data;
  }

  // If the reviewer pasted back a doc that still has its own frontmatter, that
  // wins — otherwise merge their body under the preserved original frontmatter.
  const incoming = readFrontmatterDoc<Record<string, unknown>>(editedContent);
  const merged = { ...frontmatter, ...incoming.data, editedByReviewerAt: new Date().toISOString() };

  await fs.writeFile(planPath, writeFrontmatterDoc(merged, incoming.content), 'utf8');
}

/**
 * On an IMPLEMENTATION_REVIEW rejection, reverts code/ back to exactly the commit
 * captured right before the Implementation stage ran (i.e. right after the approved
 * agent team was promoted), discarding whatever the Implementation stage did.
 */
async function revertImplementationCode(projectId: string, loopId: string): Promise<void> {
  const shaPath = paths.implementationPreStageShaPath(projectId, loopId);
  if (!(await pathExists(shaPath))) {
    logger.warn({ projectId, loopId }, 'no pre-stage sha recorded; skipping code/ revert on rejection');
    return;
  }
  const sha = (await fs.readFile(shaPath, 'utf8')).trim();
  await hardResetTo(paths.codeDir(projectId), sha);
  logger.info({ projectId, loopId, sha }, 'reverted code/ to pre-implementation state after rejection');
}
