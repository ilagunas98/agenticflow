import fs from 'node:fs/promises';
import { eventBus } from '../events/bus.js';
import { hardResetTo } from '../git/gitClient.js';
import * as paths from '../projects/paths.js';
import { getProject, saveProject } from '../projects/projectStore.js';
import {
  type HistoryEntry,
  historyEntrySchema,
  type PipelineState,
  pipelineStateSchema,
  type ReviewDecision,
} from '../projects/schemas.js';
import { loopDirName } from '../utils/ids.js';
import { logger } from '../utils/logger.js';
import { promoteAgentTeam, PromotionError } from './agentTeamPromotion.js';
import {
  canTransition,
  isClaudeStage,
  isReviewGate,
  NEXT_STAGE,
  REVIEW_GATES,
  type Stage,
} from './stateMachine.js';

export class OrchestratorError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number = 409,
  ) {
    super(message);
    this.name = 'OrchestratorError';
  }
}

export interface StageRunContext {
  projectId: string;
  loopId: string;
  stage: Stage;
  /** Reviewer notes from a prior rejection of this same stage, if any. */
  rejectionNotes?: string;
}

export interface StageHandler {
  run(ctx: StageRunContext): Promise<{ summary: string }>;
}

const stageHandlers = new Map<Stage, StageHandler>();

export function registerStageHandler(stage: Stage, handler: StageHandler): void {
  stageHandlers.set(stage, handler);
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

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

export async function loadState(projectId: string): Promise<PipelineState | null> {
  const p = paths.stateJsonPath(projectId);
  if (!(await pathExists(p))) return null;
  const raw = await fs.readFile(p, 'utf8');
  return pipelineStateSchema.parse(JSON.parse(raw));
}

async function saveState(state: PipelineState): Promise<void> {
  await fs.writeFile(paths.stateJsonPath(state.projectId), JSON.stringify(state, null, 2), 'utf8');
}

async function appendHistory(
  projectId: string,
  entry: Omit<HistoryEntry, 'ts'>,
): Promise<void> {
  const full: HistoryEntry = historyEntrySchema.parse({ ...entry, ts: new Date().toISOString() });
  await fs.appendFile(paths.historyJsonlPath(projectId), `${JSON.stringify(full)}\n`, 'utf8');
}

export async function readHistory(projectId: string): Promise<HistoryEntry[]> {
  const p = paths.historyJsonlPath(projectId);
  if (!(await pathExists(p))) return [];
  const raw = await fs.readFile(p, 'utf8');
  return raw
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => historyEntrySchema.parse(JSON.parse(line)));
}

/**
 * Rebuilds state.json from history.jsonl's last entry. Used for recovery
 * when state.json is missing or suspected stale, since history is the
 * source of truth.
 */
export async function rebuildStateFromHistory(projectId: string): Promise<PipelineState | null> {
  const history = await readHistory(projectId);
  const last = history.at(-1);
  if (!last) return null;
  const state: PipelineState = {
    projectId,
    currentLoopId: last.loopId,
    currentStage: last.toStage,
    currentStatus: last.status,
    updatedAt: last.ts,
  };
  await saveState(state);
  return state;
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

export interface StartLoopInput {
  title: string;
  ideaMarkdown: string;
}

/**
 * Consumes an idea (written directly as a human-authored ideation entry) and
 * starts a new loop at PLANNING(pending). Full ideation-entry picking/promotion
 * UI is a later phase; this covers the minimal "human supplies today's idea"
 * path needed to exercise the pipeline end-to-end.
 */
export async function startLoop(projectId: string, input: StartLoopInput): Promise<PipelineState> {
  const project = await getProject(projectId);
  const existing = await loadState(projectId);
  if (existing && existing.currentStatus !== 'completed' && project.currentLoop > 0) {
    throw new OrchestratorError(
      `Project ${projectId} already has an active loop (${existing.currentLoopId}, stage ${existing.currentStage}/${existing.currentStatus}). Finish or abandon it before starting another.`,
    );
  }

  const loopNumber = project.currentLoop + 1;
  const loopId = loopDirName(loopNumber);
  const ideaSlug = input.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  const ideationSeq = loopNumber;
  const ideationFileName = `${String(ideationSeq).padStart(4, '0')}-${ideaSlug || 'idea'}.md`;

  await fs.mkdir(paths.loopDir(projectId, loopId), { recursive: true });

  const frontmatterDoc = [
    '---',
    `id: idea-${ideationSeq}`,
    'source: human',
    'status: consumed',
    `createdAt: ${new Date().toISOString()}`,
    `title: ${JSON.stringify(input.title)}`,
    '---',
    '',
    input.ideaMarkdown.trim(),
    '',
  ].join('\n');

  await fs.writeFile(
    `${paths.ideationDir(projectId)}/${ideationFileName}`,
    frontmatterDoc,
    'utf8',
  );
  await fs.writeFile(paths.loopIdeaPath(projectId, loopId), frontmatterDoc, 'utf8');

  const state: PipelineState = {
    projectId,
    currentLoopId: loopId,
    currentStage: 'PLANNING',
    currentStatus: 'pending',
    updatedAt: new Date().toISOString(),
  };
  await saveState(state);
  await appendHistory(projectId, {
    loopId,
    fromStage: 'IDEATION',
    toStage: 'PLANNING',
    status: 'pending',
    actor: 'human',
    note: `Loop started from idea "${input.title}"`,
  });

  project.currentLoop = loopNumber;
  project.currentStage = 'PLANNING';
  await saveProject(project);

  return state;
}

export interface StartStageOptions {
  maxConcurrent: number;
}

/**
 * Starts the current pending/rejected/failed_interrupted Claude stage. If a
 * real handler is registered (Planning, in this phase) it runs for real,
 * asynchronously, and calls back into completeStage/failStage on the SDK's
 * message stream. If no handler is registered yet, the stage transitions to
 * `running` and stays there for a human/test to resolve via
 * `completeStageStub` — this proves the state-machine plumbing for stages
 * that aren't wired to Claude yet.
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
    note: rejectionNotes ? 'Retrying after rejection' : undefined,
  });
  eventBus.publish({ type: 'stage_started', projectId, loopId: state.currentLoopId, stage: state.currentStage });

  const handler = stageHandlers.get(state.currentStage);
  if (!handler) {
    logger.info(
      { projectId, stage: state.currentStage },
      'no real handler registered for this stage yet; left running for manual/stub completion',
    );
    return running;
  }

  const release = await acquireRunSlot(opts.maxConcurrent);
  void (async () => {
    try {
      const result = await handler.run({
        projectId,
        loopId: state.currentLoopId,
        stage: state.currentStage,
        rejectionNotes,
      });
      await completeStage(projectId, result.summary);
    } catch (err) {
      await failStage(projectId, err instanceof Error ? err.message : String(err));
    } finally {
      release();
    }
  })();

  return running;
}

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

  const next = NEXT_STAGE[state.currentStage];
  const nextStage: Stage = next === 'LOOP_COMPLETE' ? 'IDEATION' : next;
  const nextStatus = next === 'LOOP_COMPLETE' ? 'pending' : isReviewGate(nextStage) ? 'awaiting_review' : 'pending';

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
    fromStage: state.currentStage,
    toStage: nextStage,
    status: nextStatus,
    actor: 'claude',
    note: summary,
  });

  if (next === 'LOOP_COMPLETE') {
    const project = await getProject(projectId);
    project.currentStage = 'IDEATION';
    await saveProject(project);
  }

  eventBus.publish({
    type: nextStatus === 'awaiting_review' ? 'review_required' : 'stage_completed',
    projectId,
    loopId: state.currentLoopId,
    stage: nextStage,
    data: { summary },
  });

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
}

// Only PLAN_REVIEW has a single-document "edited" artifact in the plain overwrite-with-content
// sense. AGENT_DESIGN_REVIEW's artifact is multiple files (edited via a dedicated per-file
// staging endpoint before approval — see api/routes/loops.ts) and IMPLEMENTATION_REVIEW's
// artifact is a diff of real code, neither of which fits "replace this one file's text".
const REVIEW_ARTIFACT_PATH: Partial<Record<Stage, (projectId: string, loopId: string) => string>> = {
  PLAN_REVIEW: paths.planMdPath,
};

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
    await fs.writeFile(
      reviewJsonPathFn(projectId, state.currentLoopId),
      JSON.stringify(decision, null, 2),
      'utf8',
    );
  }

  if (input.status === 'edited' && input.editedContent !== undefined) {
    const artifactPathFn = REVIEW_ARTIFACT_PATH[gateStage];
    if (artifactPathFn) {
      await fs.writeFile(artifactPathFn(projectId, state.currentLoopId), input.editedContent, 'utf8');
    }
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

  return updated;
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
