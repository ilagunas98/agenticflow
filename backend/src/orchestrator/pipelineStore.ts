import fs from 'node:fs/promises';
import * as paths from '../projects/paths.js';
import {
  type HistoryEntry,
  historyEntrySchema,
  type PipelineState,
  pipelineStateSchema,
} from '../projects/schemas.js';
import { writeFileAtomic } from '../utils/atomicFile.js';

/**
 * Low-level persistence for the two pipeline files: the append-only
 * `pipeline/history.jsonl` (source of truth) and the derived `pipeline/state.json`
 * snapshot. Split out of orchestrator.ts so `loopLifecycle.ts` can persist
 * transitions without importing the orchestrator back (which would be circular).
 *
 * Nothing outside orchestrator.ts / loopLifecycle.ts should call the mutators here —
 * `startStage`/`completeStage`/`applyReview`/`startLoop` remain the only sanctioned
 * ways to move pipeline state.
 */

export async function pathExists(p: string): Promise<boolean> {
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

export async function saveState(state: PipelineState): Promise<void> {
  // Atomic (temp + rename), for the same reason saveProject is: state.json is
  // written by auto-advance and the scheduler off the fire-and-forget path
  // while routes, the SSE layer and tests read it. See utils/atomicFile.ts.
  await writeFileAtomic(paths.stateJsonPath(state.projectId), JSON.stringify(state, null, 2));
}

export async function appendHistory(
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
