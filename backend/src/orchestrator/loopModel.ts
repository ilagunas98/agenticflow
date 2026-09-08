import fs from 'node:fs/promises';
import { ZodError } from 'zod';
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
 * The one place `model.json` is read and parsed, and the only one that can tell
 * **absent** from **invalid**.
 *
 * That distinction is the whole point of this type: an absent file is the
 * normal state of every loop that never picked a model, so it must stay a
 * silent "inherit" forever; an invalid file is a human's typo that a caller may
 * legitimately want to refuse on (`modelValidation.ts`), rather than silently
 * running the whole loop on a model the operator did not choose.
 *
 * Never throws — the fail-closed readers below and the refusing reader in
 * `modelValidation.ts` both build on this single read.
 */
export type LoopModelRead =
  | { kind: 'absent' }
  | { kind: 'ok'; state: LoopModelState }
  | { kind: 'invalid'; reason: string };

/** Keeps a `reason` short enough to sit inside an HTTP error message. */
const MAX_REASON_LENGTH = 200;

function truncateReason(reason: string): string {
  const oneLine = reason.replace(/\s+/g, ' ').trim();
  return oneLine.length > MAX_REASON_LENGTH ? `${oneLine.slice(0, MAX_REASON_LENGTH - 1)}…` : oneLine;
}

/**
 * Describes *why* a `model.json` would not parse, without ever quoting what was
 * in it. V8's own `JSON.parse` message embeds a snippet of the input
 * (`Unexpected token 'h', "{ this is n"... is not valid JSON`), so the raw
 * message cannot be passed through: this `reason` ends up in an HTTP 409 body
 * and in logs, and a model.json is a file a human may have pasted anything into.
 */
function describeParseFailure(err: unknown): string {
  if (err instanceof ZodError) {
    return truncateReason(
      err.issues
        .map((issue) => {
          const p = issue.path.join('.');
          return p ? `${p}: ${issue.message}` : issue.message;
        })
        .join('; '),
    );
  }
  if (err instanceof SyntaxError) {
    const at = /position (\d+)/.exec(err.message);
    return at ? `not valid JSON (at position ${at[1]})` : 'not valid JSON';
  }
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code) return `could not be read (${code})`;
  return truncateReason(err instanceof Error ? err.message : String(err));
}

export async function readLoopModel(projectId: string, loopId: string): Promise<LoopModelRead> {
  const p = paths.loopModelPath(projectId, loopId);
  if (!(await pathExists(p))) return { kind: 'absent' };
  try {
    return { kind: 'ok', state: loopModelStateSchema.parse(JSON.parse(await fs.readFile(p, 'utf8'))) };
  } catch (err) {
    // A file that disappeared between the existence check and the read is
    // absent, not invalid — the same race pathExists() already tolerates.
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return { kind: 'absent' };
    return { kind: 'invalid', reason: describeParseFailure(err) };
  }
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

/**
 * Thin read for the GUI/routes. `undefined` when no model.json exists yet —
 * and also when one exists but doesn't parse, which is what keeps this read
 * safe on `startStage`'s hot path.
 */
export async function getLoopModelState(
  projectId: string,
  loopId: string,
): Promise<LoopModelState | undefined> {
  const read = await readLoopModel(projectId, loopId);
  if (read.kind === 'ok') return read.state;
  if (read.kind === 'invalid') {
    logger.warn(
      { projectId, loopId, err: read.reason },
      'failed to parse model.json; treating as inherit (no explicit model)',
    );
  }
  return undefined;
}
