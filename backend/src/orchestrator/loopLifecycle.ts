import fs from 'node:fs/promises';
import * as paths from '../projects/paths.js';
import {
  createIdeationEntry,
  getIdeationEntry,
  IdeationEntryNotFoundError,
  updateIdeationEntry,
} from '../projects/ideationStore.js';
import { getProject, saveProject } from '../projects/projectStore.js';
import type { IdeationEntry, LoopModelAlias, PipelineState } from '../projects/schemas.js';
import { loopDirName } from '../utils/ids.js';
import { logger } from '../utils/logger.js';
import { readFrontmatterDoc, writeFrontmatterDoc } from '../utils/markdown.js';
import { setAutonomousMode } from './autonomousMode.js';
import { LoopLifecycleError } from './errors.js';
import { getLoopModelState, setLoopModel } from './loopModel.js';
import { checkModelAvailability } from './modelValidation.js';
import { appendHistory, loadState, readHistory, saveState } from './pipelineStore.js';
import { ensureCodeLevelWithRemote } from './preLoopSync.js';

// Defined in errors.js, not here, so preLoopSync.ts can subclass it without
// importing this module back (see errors.ts). Re-exported so every existing
// import site — api/routes/pipeline.ts among them — keeps working, and keeps
// getting the same class identity its `instanceof` checks rely on.
export { LoopLifecycleError } from './errors.js';

/**
 * Start a loop either by promoting an existing ideation entry (the normal path,
 * driven by the Ideation page) or by supplying a fresh idea inline, which creates
 * the ideation entry first and then consumes it. Either way exactly one ideation
 * entry backs each loop.
 */
export type StartLoopInput =
  | { ideationEntryId: string; autonomous?: boolean; model?: LoopModelAlias }
  | { title: string; ideaMarkdown: string; autonomous?: boolean; model?: LoopModelAlias };

/**
 * A project can start a new loop when it has never run one, or when its previous
 * loop has closed out — which is exactly the state completeStage() leaves behind
 * after BUGFIX: back on IDEATION.
 *
 * (The earlier guard here compared `currentStatus !== 'completed'`, a status the
 * pipeline never actually writes on loop close, so every project was permanently
 * stuck after its first loop.)
 */
export function loopStartBlockedReason(
  projectId: string,
  state: PipelineState | null,
): string | undefined {
  if (!state) return undefined;
  if (state.currentStage === 'IDEATION') return undefined;
  return (
    `Project ${projectId} already has an active loop (${state.currentLoopId}, stage ` +
    `${state.currentStage}/${state.currentStatus}). Finish it before starting another.`
  );
}

export async function canStartLoop(
  projectId: string,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const reason = loopStartBlockedReason(projectId, await loadState(projectId));
  return reason ? { ok: false, reason } : { ok: true };
}

export async function startLoop(projectId: string, input: StartLoopInput): Promise<PipelineState> {
  const project = await getProject(projectId);

  const gate = await canStartLoop(projectId);
  if (!gate.ok) throw new LoopLifecycleError(gate.reason);

  // Reconcile code/ with its remote before anything is mutated. The placement
  // is load-bearing: this route both promotes an existing ideation entry and
  // creates one inline from a title + body, so a block after this point would
  // strand a half-created idea. Here, throwing is a clean no-op — the entry
  // stays `pending`, state.json is untouched, no loop directory exists and no
  // history is appended.
  await ensureCodeLevelWithRemote(projectId);

  // Refuse an unusable model here, for the same reason and at the same point:
  // loop start is the only place a model is *picked*, so it is the only place
  // "pick a different one" is actionable — and a block after this point would
  // strand a half-created idea. Availability only; there is no model.json yet
  // to be structurally invalid, and an absent or 'inherit' choice is the
  // ordinary case that must stay a silent no-op. Fail-open otherwise: with no
  // probe registered the check always passes (see checkModelAvailability).
  if (input.model && input.model !== 'inherit') {
    const availability = await checkModelAvailability(input.model);
    if (!availability.ok) {
      throw new LoopLifecycleError(
        `Cannot start a loop on model '${input.model}': this Claude session does not offer it. ` +
          `Available models: ${availability.alternatives.join(', ')}. Start the loop with a ` +
          `different model, or leave the model unset to use the session default.`,
        409,
      );
    }
  }

  let entry: IdeationEntry;
  if ('ideationEntryId' in input) {
    try {
      entry = await getIdeationEntry(projectId, input.ideationEntryId);
    } catch (err) {
      if (err instanceof IdeationEntryNotFoundError) {
        throw new LoopLifecycleError(err.message, 404);
      }
      throw err;
    }
    if (entry.status === 'consumed') {
      throw new LoopLifecycleError(
        `Ideation entry ${entry.id} was already consumed by ${entry.loopId ?? 'a previous loop'}.`,
      );
    }
  } else {
    entry = await createIdeationEntry(projectId, { title: input.title, body: input.ideaMarkdown });
  }

  const loopNumber = project.currentLoop + 1;
  const loopId = loopDirName(loopNumber);
  await fs.mkdir(paths.loopDir(projectId, loopId), { recursive: true });

  // Loop-scoped opt-in for Autonomous Mode. Absence of the file already means
  // "not autonomous" via `isAutonomousMode`'s fail-closed read, so there is no
  // need to write a `false` record when `input.autonomous` isn't set.
  if (input.autonomous) {
    await setAutonomousMode(projectId, loopId, true, 'human');
  }

  // Loop-scoped model choice. Absence of the file already means "inherit" (no
  // explicit Options.model) via getLoopModel's fail-closed read, so there is
  // no need to write a record when input.model is unset or explicitly 'inherit'.
  if (input.model && input.model !== 'inherit') {
    await setLoopModel(projectId, loopId, input.model, 'human');
  }

  const consumedAt = new Date().toISOString();
  const consumed = await updateIdeationEntry(projectId, entry.id, {
    status: 'consumed',
    consumedAt,
    loopId,
  });

  // The loop gets its own immutable snapshot of the idea — later edits to the
  // ideation entry must not retroactively change what a loop was planned against.
  await fs.writeFile(
    paths.loopIdeaPath(projectId, loopId),
    writeFrontmatterDoc(
      {
        id: consumed.id,
        source: consumed.source,
        title: consumed.title,
        createdAt: consumed.createdAt,
        consumedAt,
        loopId,
        kind: consumed.kind,
      },
      consumed.body,
    ),
    'utf8',
  );

  const state: PipelineState = {
    projectId,
    currentLoopId: loopId,
    currentStage: 'PLANNING',
    currentStatus: 'pending',
    updatedAt: consumedAt,
  };
  await saveState(state);
  await appendHistory(projectId, {
    loopId,
    fromStage: 'IDEATION',
    toStage: 'PLANNING',
    status: 'pending',
    actor: 'human',
    note: `Loop started from ${consumed.source} idea "${consumed.title}" (${consumed.id})`,
  });

  project.currentLoop = loopNumber;
  project.currentStage = 'PLANNING';
  await saveProject(project);

  logger.info({ projectId, loopId, ideaId: consumed.id }, 'loop started');
  return state;
}

export interface LoopIdeaSnapshot {
  ideaId?: string;
  title?: string;
  source?: string;
  /**
   * `'feature'` or `'bug'` (see `schemas.ts`'s `ideationKindSchema`). Optional
   * and read tolerantly, like `source`/`title` — a loop started before this
   * field existed has no `kind` in its `idea.md` frontmatter, and that must
   * read as "unknown", never throw. `contextAssembly.ts`'s
   * `assemblePlanningContext` is the one consumer that branches on it.
   */
  kind?: string;
}

/**
 * Reads a loop's immutable idea snapshot (`loops/<loopId>/idea.md`, written once
 * by `startLoop`), via `utils/markdown.ts`'s real frontmatter parser rather than
 * a hand-rolled regex. Returns `undefined` — never throws — when the file is
 * absent: a loop pruned by retention, or one started before this snapshot
 * existed, is a normal, expected state, not an error. This is the one place in
 * the codebase that knows how to parse this file; `finalizeLoop` below and the
 * `GET /:id/loops/:loopId/idea` route both call it instead of re-parsing the
 * frontmatter themselves.
 */
export async function readLoopIdeaSnapshot(
  projectId: string,
  loopId: string,
): Promise<LoopIdeaSnapshot | undefined> {
  let raw: string;
  try {
    raw = await fs.readFile(paths.loopIdeaPath(projectId, loopId), 'utf8');
  } catch {
    return undefined;
  }
  const { data } = readFrontmatterDoc<{ id?: string; title?: string; source?: string; kind?: string }>(raw);
  return { ideaId: data.id, title: data.title, source: data.source, kind: data.kind };
}

export interface LoopSummary {
  loopId: string;
  ideaId?: string;
  ideaTitle?: string;
  startedAt?: string;
  finishedAt: string;
  transitions: number;
  rejections: number;
  /**
   * Populated (best-effort, read-modify-write) by
   * `orchestrator/autonomousPullRequest.ts` after an autonomous loop's PR is
   * opened — not by `finalizeLoop` itself, which runs before that push. A
   * loop's own permanent `loop.json` record is where a human finds the PR
   * link again later, since `project.json`'s `remote.lastPullRequest` is
   * overwritten by the next loop.
   */
  pullRequest?: { url: string; number: number };
  /**
   * The model alias chosen at loop start (orchestrator/loopModel.ts), if any.
   * Absent when the loop never picked one (or picked 'inherit') — best-effort
   * read in finalizeLoop below, never throws.
   */
  model?: string;
}

/**
 * Closes out a loop after BUGFIX completes: writes a `loop.json` summary derived
 * from history and parks the project back on IDEATION, ready for the next loop's
 * ideation entry to be promoted.
 */
export async function finalizeLoop(projectId: string, loopId: string): Promise<LoopSummary> {
  const history = (await readHistory(projectId)).filter((h) => h.loopId === loopId);

  // A loop with no idea snapshot is odd but not worth failing finalization over
  // (readLoopIdeaSnapshot returns undefined rather than throwing in that case).
  const snapshot = await readLoopIdeaSnapshot(projectId, loopId);
  const ideaId = snapshot?.ideaId;
  const ideaTitle = snapshot?.title;

  // Best-effort, like the idea snapshot above — getLoopModelState never
  // throws, so a missing/unreadable model.json just leaves `model` unset.
  const modelState = await getLoopModelState(projectId, loopId);

  const summary: LoopSummary = {
    loopId,
    ideaId,
    ideaTitle,
    startedAt: history[0]?.ts,
    finishedAt: new Date().toISOString(),
    transitions: history.length,
    rejections: history.filter((h) => h.status === 'rejected').length,
    ...(modelState ? { model: modelState.model } : {}),
  };

  await fs.mkdir(paths.loopDir(projectId, loopId), { recursive: true });
  await fs.writeFile(paths.loopSummaryPath(projectId, loopId), JSON.stringify(summary, null, 2), 'utf8');

  const project = await getProject(projectId);
  project.currentStage = 'IDEATION';
  await saveProject(project);

  logger.info({ projectId, loopId, rejections: summary.rejections }, 'loop finalized');
  return summary;
}
