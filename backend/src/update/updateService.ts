import fs from 'node:fs/promises';
import path from 'node:path';
import { buildReleaseNotes, type ReleaseNotes } from '../claude/releaseNotesGenerator.js';
import { config } from '../config.js';
import { gitClient } from '../git/gitClient.js';
import { loadState } from '../orchestrator/pipelineStore.js';
import * as paths from '../projects/paths.js';
import { listProjects } from '../projects/projectStore.js';
import { logger } from '../utils/logger.js';
import { applyUpdate, readUpdateStatus, type ApplyUpdateResult, type UpdateStatusRecord } from './applyUpdate.js';
import { checkForUpdate, type UpdateBlocker, type UpdateCheck } from './updateChecker.js';

/**
 * The config-aware layer over update/updateChecker.ts and update/applyUpdate.ts,
 * which are both deliberately config-free so they can be tested against local
 * repos. Everything here is about the *running server*: which repo it lives in,
 * how often the GUI may pay for a network fetch, and which of its own projects
 * would be damaged by the restart an update causes.
 *
 * The update source is the mirror: the repo the server runs from
 * (`MIRROR_REPO_PATH`) and the remote it already shares with the pipeline's dev
 * copy. That is deliberate rather than a second configuration — the automatic
 * fast-forward in orchestrator/mirrorSync.ts and this human-gated one must
 * always be talking about the same two repos.
 */

export interface RunningStage {
  projectId: string;
  stage: string;
}

export interface UpdateStatusResponse extends UpdateCheck {
  enabled: boolean;
  runningStages: RunningStage[];
}

interface CacheEntry {
  result: UpdateStatusResponse;
  at: number;
}

let cache: CacheEntry | undefined;

/** Drops the cached check. Called after an apply, and by tests between fixtures. */
export function invalidateUpdateCache(): void {
  cache = undefined;
}

function updateSource(): { repoPath: string; branch: string; tokenEnvVar?: string } | undefined {
  if (!config.updateEnabled || !config.mirrorRepoPath) return undefined;
  return {
    repoPath: config.mirrorRepoPath,
    branch: config.mirrorBranch,
    tokenEnvVar: config.mirrorTokenEnvVar,
  };
}

function disabledResponse(): UpdateStatusResponse {
  return {
    available: false,
    behind: 0,
    ahead: 0,
    currentSha: '',
    commits: [],
    files: [],
    depsChanged: false,
    dirty: false,
    diverged: false,
    blockers: ['disabled'],
    branch: config.mirrorBranch,
    remoteName: 'origin',
    checkedAt: new Date().toISOString(),
    enabled: false,
    runningStages: [],
  };
}

/**
 * Every project currently holding a `running` stage. An update restarts the
 * server, which kills those Claude subprocesses and leaves the stages to be
 * reclassified `failed_interrupted` on boot — the same reasoning that makes
 * git/workingTreeCommit.ts skip while a stage is running, applied to a much
 * bigger hammer.
 */
async function runningStages(): Promise<RunningStage[]> {
  const running: RunningStage[] = [];
  for (const project of await listProjects()) {
    const state = await loadState(project.id).catch(() => undefined);
    if (state?.currentStatus === 'running') {
      running.push({ projectId: project.id, stage: state.currentStage });
    }
  }
  return running;
}

/**
 * The check the GUI polls. Cached for `UPDATE_CHECK_TTL_MS` so N open browser
 * tabs cost one network fetch rather than N; `force` bypasses it for an
 * explicit refresh.
 */
export async function getUpdateStatus(force = false): Promise<UpdateStatusResponse> {
  const source = updateSource();
  if (!source) return disabledResponse();

  if (!force && cache && Date.now() - cache.at < config.updateCheckTtlMs) {
    return cache.result;
  }

  const check = await checkForUpdate(source);
  const stages = await runningStages();
  const blockers: UpdateBlocker[] = [...check.blockers];
  if (stages.length > 0 && !blockers.includes('stage-running')) blockers.push('stage-running');

  const result: UpdateStatusResponse = { ...check, blockers, enabled: true, runningStages: stages };
  cache = { result, at: Date.now() };
  return result;
}

/**
 * Patch notes for the pending update, cached on disk against the exact commit
 * range they describe. The generation is lazy — polling the check costs
 * nothing, and only opening the update page pays for a Claude call, once.
 */
export async function getReleaseNotes(): Promise<(ReleaseNotes & { fromSha: string; toSha: string }) | undefined> {
  const source = updateSource();
  if (!source) return undefined;

  const check = await getUpdateStatus();
  if (!check.available || !check.targetSha) return undefined;

  const cachePath = paths.appUpdateNotesPath(check.currentSha, check.targetSha);
  try {
    const cached = JSON.parse(await fs.readFile(cachePath, 'utf8')) as ReleaseNotes;
    return { ...cached, fromSha: check.currentSha, toSha: check.targetSha };
  } catch {
    // Not generated yet (or unreadable) — fall through and generate.
  }

  let diffStat = '';
  try {
    diffStat = (
      await gitClient(source.repoPath).raw(['diff', '--stat', `${check.currentSha}...${check.targetSha}`])
    ).trim();
  } catch {
    // A diffstat is nice to have, not required — the commit log carries the notes.
  }

  const notes = await buildReleaseNotes({ repoPath: source.repoPath, commits: check.commits, diffStat });

  // Only a real Claude summary is worth caching: the mechanical fallback is
  // free to recompute, and caching it would pin a failed generation in place
  // for as long as the update is pending.
  if (notes.generated) {
    try {
      await fs.mkdir(path.dirname(cachePath), { recursive: true });
      await fs.writeFile(cachePath, `${JSON.stringify(notes, null, 2)}\n`, 'utf8');
    } catch (err) {
      logger.warn({ err }, 'could not cache release notes');
    }
  }

  return { ...notes, fromSha: check.currentSha, toSha: check.targetSha };
}

export interface RunUpdateOptions {
  targetSha: string;
  /** Overrides `UPDATE_VERIFY_COMMANDS` for one run. */
  verifyCommands?: string[];
}

/** Runs the gated update against the configured source. */
export async function runUpdate(opts: RunUpdateOptions): Promise<ApplyUpdateResult> {
  const source = updateSource();
  if (!source) {
    return {
      ok: false,
      phase: 'failed',
      fromSha: '',
      toSha: opts.targetSha,
      verification: [],
      kind: 'blocked',
      blockers: ['disabled'],
      error: 'Updates are disabled: set MIRROR_REPO_PATH (and UPDATE_ENABLED=true) to enable them.',
    };
  }

  const stages = await runningStages();
  const result = await applyUpdate({
    ...source,
    expectedTargetSha: opts.targetSha,
    verifyCommands: opts.verifyCommands ?? config.updateVerifyCommands,
    verifyTimeoutMs: config.updateVerifyTimeoutMs,
    statusPath: paths.appUpdateStatusPath(),
    extraBlockers: stages.length > 0 ? ['stage-running'] : [],
  });

  invalidateUpdateCache();
  return result;
}

/** The persisted apply record, reconciled against HEAD — see readUpdateStatus. */
export async function getLastUpdateRecord(): Promise<UpdateStatusRecord | undefined> {
  const source = updateSource();
  if (!source) return undefined;
  return readUpdateStatus(paths.appUpdateStatusPath(), source.repoPath);
}
