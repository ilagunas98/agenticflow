import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';
import { eventBus } from '../events/bus.js';
import { gitClient, isClean } from '../git/gitClient.js';
import { type RemoteTarget, runRemoteGit, scrubSecrets } from '../git/remoteClient.js';
import { logger } from '../utils/logger.js';

/**
 * Keeps this repo (the checkout the server runs from) and the pipeline's dev
 * copy of it in step, through the remote they now share. The dev copy's half
 * is already handled — auto-commit plus auto-push at loop close — so this
 * module is only the *other* side: bring this repo up to whatever the dev copy
 * published, and publish anything committed here that the dev copy hasn't seen.
 *
 * Three rules make this safe to run unattended against a working repo:
 *
 *  1. **Fast-forward only.** Never merge, never rebase, never force. Real
 *     divergence is reported and left alone — resolving it is a human's job,
 *     and a wrong automatic resolution here would rewrite the user's own work.
 *  2. **Never commit.** Uncommitted work in this repo means skip entirely.
 *     The auto-commit in git/workingTreeCommit.ts is for the pipeline's `code/`
 *     sandbox; this is the operator's actual workspace and is never written to
 *     beyond a fast-forward.
 *  3. **Never throw into the caller.** Fired fire-and-forget at loop close, so
 *     every failure is a logged event, not a stalled pipeline.
 */

export type MirrorSkipReason =
  | 'disabled' // MIRROR_ENABLED=false, or no MIRROR_REPO_PATH configured
  | 'unavailable' // the path isn't there, or isn't a git repo
  | 'no-remote' // nothing to sync through
  | 'dirty' // uncommitted work here
  | 'diverged'; // both sides moved; needs a human

export interface MirrorSyncResult {
  pulled: boolean;
  pushed: boolean;
  head?: string;
  skipped?: MirrorSkipReason;
  error?: string;
}

export interface MirrorSyncOptions {
  repoPath: string;
  branch: string;
  remoteName?: string;
  tokenEnvVar?: string;
}

async function isGitRepo(repoPath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(path.join(repoPath, '.git'));
    return stat.isDirectory() || stat.isFile();
  } catch {
    return false;
  }
}

/**
 * One fast-forward-only reconciliation of `repoPath` against its remote.
 * Exported separately from `triggerMirrorSync` so it can be tested directly
 * against local bare repos, with no pipeline or event bus involved.
 */
export async function syncMirror(opts: MirrorSyncOptions): Promise<MirrorSyncResult> {
  const { repoPath, branch } = opts;
  const remoteName = opts.remoteName ?? 'origin';

  if (!(await isGitRepo(repoPath))) {
    return { pulled: false, pushed: false, skipped: 'unavailable' };
  }

  const git = gitClient(repoPath);
  const remotes = await git.getRemotes(true);
  const remote = remotes.find((r) => r.name === remoteName);
  const url = remote?.refs?.fetch || remote?.refs?.push;
  if (!url) return { pulled: false, pushed: false, skipped: 'no-remote' };

  // Rule 2: a dirty tree is the operator mid-thought. Do nothing at all —
  // not even the fetch, so `git status` in their terminal stays quiet.
  if (!(await isClean(repoPath))) {
    return { pulled: false, pushed: false, skipped: 'dirty' };
  }

  const trackingRef = `refs/remotes/${remoteName}/${branch}`;
  // Goes through remoteClient so the credentialed URL is built in memory there
  // (never rebuilt here, never written to .git/config) and the call is
  // wall-clock bounded and non-interactive like every other remote call.
  const target: RemoteTarget = { url, remoteName, branch, tokenEnvVar: opts.tokenEnvVar };
  await runRemoteGit(repoPath, target, (resolved) => [
    'fetch',
    resolved,
    `+refs/heads/${branch}:${trackingRef}`,
  ]);

  const localHead = (await git.revparse(['HEAD'])).trim();
  let remoteHead: string;
  try {
    remoteHead = (await git.revparse([trackingRef])).trim();
  } catch {
    // The branch doesn't exist on the remote yet — publishing is the whole
    // point, so treat it as "we are ahead".
    remoteHead = '';
  }

  if (remoteHead && remoteHead === localHead) {
    return { pulled: false, pushed: false, head: localHead };
  }

  const behind = remoteHead ? await git.raw(['rev-list', '--count', `${localHead}..${remoteHead}`]) : '0';
  const ahead = remoteHead ? await git.raw(['rev-list', '--count', `${remoteHead}..${localHead}`]) : '1';
  const behindCount = Number(behind.trim()) || 0;
  const aheadCount = Number(ahead.trim()) || 0;

  // Rule 1: both sides moved. Anything we could do automatically here — merge,
  // rebase, reset — rewrites someone's history without being asked.
  if (behindCount > 0 && aheadCount > 0) {
    logger.warn({ repoPath, branch, aheadCount, behindCount }, 'mirror sync skipped: diverged');
    return { pulled: false, pushed: false, head: localHead, skipped: 'diverged' };
  }

  if (behindCount > 0) {
    await git.raw(['merge', '--ff-only', trackingRef]);
    const head = (await git.revparse(['HEAD'])).trim();
    logger.info({ repoPath, branch, head, commits: behindCount }, 'mirror sync: fast-forwarded');
    return { pulled: true, pushed: false, head };
  }

  await runRemoteGit(repoPath, target, (resolved) => ['push', resolved, `HEAD:refs/heads/${branch}`]);
  logger.info({ repoPath, branch, head: localHead, commits: aheadCount }, 'mirror sync: pushed');
  return { pulled: false, pushed: true, head: localHead };
}

/**
 * Fire-and-forget trigger, fired at loop close alongside `triggerRemotePush`.
 * Modelled on it exactly: the work runs inside a `void (async () => {})()` with
 * the whole body in a try/catch, so a mirror failure can never fail or stall
 * the loop that triggered it.
 */
export function triggerMirrorSync(projectId: string): void {
  void (async () => {
    try {
      if (!config.mirrorEnabled || !config.mirrorRepoPath) return;

      const result = await syncMirror({
        repoPath: config.mirrorRepoPath,
        branch: config.mirrorBranch,
        tokenEnvVar: config.mirrorTokenEnvVar,
      });

      eventBus.publish({ type: 'mirror_sync', projectId, data: result });
      if (result.skipped) {
        logger.info({ projectId, skipped: result.skipped }, 'mirror sync skipped');
      }
    } catch (err) {
      const scrubbed = scrubSecrets(err instanceof Error ? err.message : String(err), config.mirrorTokenEnvVar);
      eventBus.publish({
        type: 'mirror_sync',
        projectId,
        data: { pulled: false, pushed: false, error: scrubbed },
      });
      logger.warn({ projectId, err: scrubbed }, 'mirror sync failed (non-fatal)');
    }
  })();
}
