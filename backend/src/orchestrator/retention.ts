import fs from 'node:fs/promises';
import path from 'node:path';
import { listSessionKeys, pruneSessions } from '../claude/sessionIndex.js';
import { config } from '../config.js';
import { eventBus } from '../events/bus.js';
import * as paths from '../projects/paths.js';
import { projectExists } from '../projects/projectStore.js';
import { logger } from '../utils/logger.js';
import { pathExists } from './pipelineStore.js';

/**
 * Keeps a project's `loops/<loopId>/` artifact directories (and the matching
 * `claude-sessions/session-index.json` entries) from growing forever. Modeled
 * on `mirrorSync.ts`'s shape — planning logic and the fire-and-forget trigger
 * in one file, since there is no Claude call involved here to split out.
 *
 * `history.jsonl`, `pipeline/state.json`, and `knowledge/` are never read or
 * written by this module. `~/.claude/projects/*` SDK transcripts are
 * deliberately out of scope for automated deletion, matching the existing
 * `DELETE /:id` precedent (private, unreliable slug mapping, outside DATA_DIR).
 */

const LOOP_DIR_RE = /^loop-(\d+)$/;

export interface RetentionPlan {
  keepLoops: number;
  keptLoopIds: string[];
  pruneLoopIds: string[];
  sessionKeysToPrune: string[];
  estimatedBytes: number;
}

export interface RetentionPruneResult {
  at: string;
  ok: boolean;
  trigger: 'manual' | 'loop_completed';
  keepLoops: number;
  prunedLoopIds: string[];
  removedSessionKeys: string[];
  bytesFreed: number;
  error?: string;
}

/**
 * Never less than 2, regardless of config or a caller-supplied override — the
 * "current or previous loop must never be removed" requirement. Planning only
 * ever looks back exactly one loop (`assemblePlanningContext`'s
 * `bugfixReportPath(project.id, loopNumber - 1)`), so keeping the two
 * highest-numbered loops is both necessary and sufficient.
 */
export function resolveKeepLoops(override?: number): number {
  return Math.max(2, override ?? config.retentionKeepLoops);
}

async function listLoopIdsDescending(projectId: string): Promise<string[]> {
  const dir = paths.loopsDir(projectId);
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch {
    return [];
  }
  return entries
    .map((name) => {
      const m = LOOP_DIR_RE.exec(name);
      return m ? { name, n: Number(m[1]) } : undefined;
    })
    .filter((x): x is { name: string; n: number } => x !== undefined)
    .sort((a, b) => b.n - a.n)
    .map((x) => x.name);
}

async function dirSizeBytes(dir: string): Promise<number> {
  let total = 0;
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      total += await dirSizeBytes(full);
    } else if (entry.isFile()) {
      try {
        const stat = await fs.stat(full);
        total += stat.size;
      } catch {
        // Skip a file that disappeared between readdir and stat.
      }
    }
  }
  return total;
}

/**
 * Pure, read-only: lists candidate loops, decides what would be kept/pruned,
 * and sums the bytes that pruning would free. Never writes anything, so the
 * preview route and the actual prune can never drift from one another — both
 * call this function.
 */
export async function planRetention(
  projectId: string,
  opts?: { keepLoops?: number },
): Promise<RetentionPlan> {
  const keepLoops = resolveKeepLoops(opts?.keepLoops);
  const allLoopIds = await listLoopIdsDescending(projectId);
  const keptLoopIds = allLoopIds.slice(0, keepLoops);
  const pruneLoopIds = allLoopIds.slice(keepLoops);

  const sessionKeys = pruneLoopIds.length > 0 ? await listSessionKeys(projectId) : [];
  const pruneSet = new Set(pruneLoopIds);
  const sessionKeysToPrune = sessionKeys.filter((k) => pruneSet.has(k.split(':')[0] ?? k));

  let estimatedBytes = 0;
  for (const loopId of pruneLoopIds) {
    estimatedBytes += await dirSizeBytes(paths.loopDir(projectId, loopId));
  }

  return { keepLoops, keptLoopIds, pruneLoopIds, sessionKeysToPrune, estimatedBytes };
}

async function writeRetentionLog(projectId: string, result: RetentionPruneResult): Promise<void> {
  await fs.mkdir(paths.retentionDir(projectId), { recursive: true });
  await fs.writeFile(paths.retentionLogPath(projectId), JSON.stringify(result, null, 2), 'utf8');
}

export async function readRetentionLog(projectId: string): Promise<RetentionPruneResult | undefined> {
  const p = paths.retentionLogPath(projectId);
  if (!(await pathExists(p))) return undefined;
  return JSON.parse(await fs.readFile(p, 'utf8')) as RetentionPruneResult;
}

/**
 * Computes the plan, then actually removes the pruned loop directories and
 * their session-index entries, and records the outcome to
 * `retention/log.json` (overwritten each run — like `remote.lastPush`, only
 * the latest run matters to the UI) and as a `retention_pruned` SSE event.
 */
export async function pruneProjectArtifacts(
  projectId: string,
  trigger: 'manual' | 'loop_completed',
  opts?: { keepLoops?: number },
): Promise<RetentionPruneResult> {
  const plan = await planRetention(projectId, opts);

  for (const loopId of plan.pruneLoopIds) {
    await fs.rm(paths.loopDir(projectId, loopId), { recursive: true, force: true });
  }
  const removedSessionKeys = await pruneSessions(projectId, plan.pruneLoopIds);

  const result: RetentionPruneResult = {
    at: new Date().toISOString(),
    ok: true,
    trigger,
    keepLoops: plan.keepLoops,
    prunedLoopIds: plan.pruneLoopIds,
    removedSessionKeys,
    bytesFreed: plan.estimatedBytes,
  };
  await writeRetentionLog(projectId, result);
  eventBus.publish({ type: 'retention_pruned', projectId, data: result });
  return result;
}

/**
 * Fire-and-forget trigger, fired at loop close alongside `triggerRemotePush`/
 * `triggerMirrorSync`. Modeled on them exactly: synchronous signature, the
 * real work wrapped in a `void (async () => {...})()` IIFE, the whole body in
 * a try/catch so a failure here can never fail or stall the pipeline stage
 * that triggered it.
 */
export function triggerRetentionPrune(projectId: string, trigger: 'loop_completed'): void {
  void (async () => {
    try {
      if (!config.retentionEnabled) return;
      // Narrows (does not close) the delete-project race: a project deleted
      // between loop close and this trigger running should not throw here.
      if (!(await projectExists(projectId))) return;

      await pruneProjectArtifacts(projectId, trigger);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const failed: RetentionPruneResult = {
        at: new Date().toISOString(),
        ok: false,
        trigger,
        keepLoops: resolveKeepLoops(),
        prunedLoopIds: [],
        removedSessionKeys: [],
        bytesFreed: 0,
        error: message,
      };
      await writeRetentionLog(projectId, failed).catch(() => undefined);
      logger.warn({ projectId, err: message }, 'retention prune failed (non-fatal)');
    }
  })();
}
