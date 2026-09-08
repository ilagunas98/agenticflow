import fs from 'node:fs/promises';
import * as paths from '../projects/paths.js';
import { type LoopModelAlias, type LoopModelState, loopModelStateSchema } from '../projects/schemas.js';
import { logger } from '../utils/logger.js';
import { pathExists } from './pipelineStore.js';

/**
 * Per-loop model picker's persistence: `loops/<loopId>/model.json`.
 * Deliberately pure — this module must NOT import orchestrator.ts, so that
 * orchestrator.ts (which needs `getLoopModel` on its hot path, inside
 * `startStage`) can import this one without a cycle, mirroring the
 * `autonomousMode.ts` / `pipelineStore.ts` / `loopLifecycle.ts` precedent.
 */

export async function setLoopModel(
  projectId: string,
  loopId: string,
  model: Exclude<LoopModelAlias, 'inherit'>,
  updatedBy: 'human' | 'system' = 'human',
): Promise<LoopModelState> {
  const state = loopModelStateSchema.parse({
    model,
    updatedAt: new Date().toISOString(),
    updatedBy,
  } satisfies LoopModelState);

  const p = paths.loopModelPath(projectId, loopId);
  await fs.mkdir(paths.loopDir(projectId, loopId), { recursive: true });
  await fs.writeFile(p, JSON.stringify(state, null, 2), 'utf8');
  return state;
}

/**
 * Fail-closed to `undefined` on a missing file, a parse error, or a missing
 * `loopId` — never throws. Mirrors `isAutonomousMode`'s posture: unknown is
 * never treated as an explicit model choice, it's treated as "inherit" (no
 * `Options.model` passed to the SDK at all). This is the read `startStage`
 * relies on to be a no-op for every ordinary loop that never picked a model.
 */
export async function getLoopModel(
  projectId: string,
  loopId: string | undefined | null,
): Promise<string | undefined> {
  if (!loopId) return undefined;
  try {
    const state = await getLoopModelState(projectId, loopId);
    return state?.model;
  } catch (err) {
    logger.warn(
      { projectId, loopId, err: err instanceof Error ? err.message : String(err) },
      'failed to read loop model state; treating as inherit (no explicit model)',
    );
    return undefined;
  }
}

/** Thin read for the GUI/routes. `undefined` when no model.json exists yet. */
export async function getLoopModelState(
  projectId: string,
  loopId: string,
): Promise<LoopModelState | undefined> {
  const p = paths.loopModelPath(projectId, loopId);
  if (!(await pathExists(p))) return undefined;
  try {
    return loopModelStateSchema.parse(JSON.parse(await fs.readFile(p, 'utf8')));
  } catch (err) {
    logger.warn(
      { projectId, loopId, err: err instanceof Error ? err.message : String(err) },
      'failed to parse model.json; treating as inherit (no explicit model)',
    );
    return undefined;
  }
}
