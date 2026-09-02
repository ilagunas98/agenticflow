import fs from 'node:fs/promises';
import * as paths from '../projects/paths.js';
import { type AutonomousModeState, autonomousModeStateSchema } from '../projects/schemas.js';
import { logger } from '../utils/logger.js';
import { pathExists } from './pipelineStore.js';

/**
 * Autonomous Mode's per-loop persistence: `loops/<loopId>/autonomous.json`.
 * Deliberately pure — this module must NOT import orchestrator.ts, so that
 * orchestrator.ts (which needs `isAutonomousMode` on its hot path, inside
 * `scheduleAutoAdvance` and `completeStage`) can import this one without a
 * cycle, mirroring the `pipelineStore.ts` / `loopLifecycle.ts` precedent.
 */

export async function setAutonomousMode(
  projectId: string,
  loopId: string,
  enabled: boolean,
  updatedBy: 'human' | 'system' = 'human',
): Promise<AutonomousModeState> {
  const state = autonomousModeStateSchema.parse({
    enabled,
    updatedAt: new Date().toISOString(),
    updatedBy,
  } satisfies AutonomousModeState);

  const p = paths.loopAutonomousPath(projectId, loopId);
  await fs.mkdir(paths.loopDir(projectId, loopId), { recursive: true });
  await fs.writeFile(p, JSON.stringify(state, null, 2), 'utf8');
  return state;
}

/**
 * Fail-closed to `false` on a missing file, a parse error, or a missing
 * `loopId` — never throws. Mirrors `evaluateDue`'s "unknown is never treated
 * as recovered" posture, inverted: unknown is never treated as autonomous.
 * This is the read every hot-path caller (`scheduleAutoAdvance`,
 * `triggerAutonomousReview`, `maybeAutoAcceptRetrySuggestion`, the loop-close
 * branch in `completeStage`) relies on to no-op for every ordinary,
 * non-autonomous loop.
 */
export async function isAutonomousMode(
  projectId: string,
  loopId: string | undefined | null,
): Promise<boolean> {
  if (!loopId) return false;
  try {
    const state = await getAutonomousModeState(projectId, loopId);
    return state?.enabled ?? false;
  } catch (err) {
    logger.warn(
      { projectId, loopId, err: err instanceof Error ? err.message : String(err) },
      'failed to read autonomous mode state; treating as not autonomous',
    );
    return false;
  }
}

/** Thin read for the GUI/routes. `undefined` when no autonomous.json exists yet. */
export async function getAutonomousModeState(
  projectId: string,
  loopId: string,
): Promise<AutonomousModeState | undefined> {
  const p = paths.loopAutonomousPath(projectId, loopId);
  if (!(await pathExists(p))) return undefined;
  try {
    return autonomousModeStateSchema.parse(JSON.parse(await fs.readFile(p, 'utf8')));
  } catch (err) {
    logger.warn(
      { projectId, loopId, err: err instanceof Error ? err.message : String(err) },
      'failed to parse autonomous.json; treating as not autonomous',
    );
    return undefined;
  }
}
