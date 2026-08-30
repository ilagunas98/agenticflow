import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import { eventBus } from '../events/bus.js';
import { workingTreeFilesReadOnly } from '../git/gitClient.js';
import * as paths from '../projects/paths.js';
import type { Stage } from './stateMachine.js';
import { logger } from '../utils/logger.js';

export interface StrayWriteReport {
  at: string;
  loopId: string;
  stage: Stage;
  /** The checkout that was dirtied — always the one the server runs from. */
  repoPath: string;
  /** Repo-relative paths that went dirty while the stage was running. */
  paths: string[];
}

/**
 * Dirty paths in the parent checkout as of each project's last stage *start*.
 * Process-local on purpose: it is a within-run comparison, and losing it to a
 * restart must degrade to "report nothing", never to "report everything".
 */
const baselines = new Map<string, string[]>();

function guardedRepoPath(): string | undefined {
  if (!config.workspaceGuardEnabled) return undefined;
  // The checkout the server runs from is the only one whose cleanliness gates
  // the pipeline's ability to improve itself: `syncMirror` skips a dirty tree
  // without even fetching, and `updateChecker` hides the update behind a
  // `dirty` blocker. Unset MIRROR_REPO_PATH means there is nothing to protect,
  // which is also why every test and any other checkout is unaffected.
  return config.mirrorRepoPath;
}

/** Records what was already dirty, so a human's own work is never attributed to a stage. */
export async function noteStageBaseline(projectId: string): Promise<void> {
  const repoPath = guardedRepoPath();
  if (!repoPath) return;
  try {
    baselines.set(projectId, await workingTreeFilesReadOnly(repoPath));
  } catch {
    // A baseline we could not read is worse than none: without it the check
    // below no-ops, which is the fail-open direction.
    baselines.delete(projectId);
  }
}

/**
 * Paths that went dirty in the parent checkout while this project's stage ran.
 *
 * Pure set difference against the baseline, exported for tests.
 */
export function newlyDirty(before: string[], after: string[]): string[] {
  const seen = new Set(before);
  return after.filter((p) => !seen.has(p));
}

/**
 * The backstop for `claude/hooks/writeConfinement.ts`.
 *
 * The hook denies file writes that resolve outside `code/`, but it can only see
 * tools that name a path — a stage under `bypassPermissions` also has `Bash`,
 * and no honest hook can confine a shell. So this reads the parent checkout
 * after every stage and reports anything that went dirty during it.
 *
 * It deliberately **detects and reports rather than reverting**. Once the hook
 * is in place the parent checkout's dirt is overwhelmingly the operator's own
 * in-progress work, and a guard that stashed or reset that would be far more
 * destructive than the problem it solves. Restoring the invariant that an
 * update is always available after a loop is served by *preventing* the stray
 * write, not by cleaning up after a human.
 *
 * Awaited (not fire-and-forget) at loop close so the report lands before
 * `triggerMirrorSync` reads the same tree; it is one read-only `git status`.
 */
export async function checkStrayWrites(
  projectId: string,
  loopId: string,
  stage: Stage,
): Promise<StrayWriteReport | undefined> {
  const repoPath = guardedRepoPath();
  if (!repoPath) return undefined;

  const before = baselines.get(projectId);
  baselines.delete(projectId);
  if (!before) return undefined;

  try {
    const after = await workingTreeFilesReadOnly(repoPath);
    const strayed = newlyDirty(before, after);
    if (strayed.length === 0) return undefined;

    const report: StrayWriteReport = {
      at: new Date().toISOString(),
      loopId,
      stage,
      repoPath,
      paths: strayed,
    };

    const logPath = paths.strayWriteLogPath(projectId);
    await fs.mkdir(path.dirname(logPath), { recursive: true });
    await fs.writeFile(logPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

    eventBus.publish({ type: 'stray_write_detected', projectId, loopId, stage, data: report });
    logger.warn(
      { projectId, loopId, stage, repoPath, paths: strayed },
      'stage left uncommitted changes in the checkout the server runs from; ' +
        'this blocks syncMirror and hides the pending app update until it is resolved',
    );
    return report;
  } catch (err) {
    // Speculative bookkeeping must never fail a stage that actually succeeded.
    logger.warn({ projectId, err }, 'stray-write check failed (non-fatal)');
    return undefined;
  }
}
