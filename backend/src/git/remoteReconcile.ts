import { gitClient } from './gitClient.js';
import { currentBranch, type RemoteTarget, runRemoteGit } from './remoteClient.js';

/**
 * The fetch / compare / fast-forward / push primitive shared by the two places
 * that reconcile a working repo against the remote it publishes to:
 * `orchestrator/mirrorSync.ts` (this server's own checkout, at loop close) and
 * `orchestrator/preLoopSync.ts` (a project's `code/` tree, at loop start).
 *
 * It is deliberately **policy-free**. It does not look at whether the tree is
 * clean, does not decide whether divergence is fatal, does not log, does not
 * publish events, and adds no error type of its own — every failure it raises
 * is a `RemoteError` thrown by `remoteClient`, already classified and already
 * scrubbed. The two callers layer their own (different) policy on top, which
 * is why the steps are exported separately as well as composed: `preLoopSync`
 * has to make a decision *between* the compare and the write.
 *
 * Every network call goes through `runRemoteGit`, so the credentialed URL is
 * built in memory, never reaches `.git/config`, and the call is wall-clock
 * bounded and non-interactive like every other remote call in the codebase.
 */

export interface RemoteComparison {
  /** Local `HEAD`. */
  head: string;
  /** The remote branch tip. Absent when the branch does not exist on the remote yet. */
  remoteHead?: string;
  /** Commits on `head` that the remote branch does not have. */
  ahead: number;
  /** Commits on the remote branch that `head` does not have. */
  behind: number;
  /** The branch actually reconciled, after resolution (see `resolveBranch`). */
  branch: string;
}

export type ReconcileOutcome =
  | { state: 'equal'; head: string }
  | { state: 'pulled'; head: string; commits: number }
  | { state: 'pushed'; head: string; commits: number }
  | { state: 'diverged'; head: string; ahead: number; behind: number };

/**
 * `git fetch` refuses a refspec whose source ref is absent. That is the normal
 * shape of "this branch has never been published", not a failure — the caller
 * needs to tell it apart from unreachable/auth, both of which must block.
 */
const MISSING_REMOTE_REF_RE = /couldn't find remote ref|no such ref|remote branch .* not found/i;

/**
 * Never assume `main` (it breaks every `master` repo, per the remote-handling
 * invariants): take the caller's branch, else the repo's own current branch,
 * else fall back. Deliberately does *not* probe the remote's `HEAD` symref the
 * way `verifyRemote` does — that is a second network round trip, and both
 * callers of this module already carry a resolved branch.
 */
async function resolveBranch(repoPath: string, cfg: RemoteTarget): Promise<string> {
  return cfg.branch ?? (await currentBranch(repoPath)) ?? 'main';
}

function trackingRefFor(cfg: RemoteTarget, branch: string): string {
  return `refs/remotes/${cfg.remoteName ?? 'origin'}/${branch}`;
}

/**
 * Fetches the remote branch into its tracking ref and counts both directions.
 * Makes **no change to the work tree** — safe to call before deciding anything.
 *
 * Throws (as `RemoteError`) when the remote is unreachable, refuses auth, or
 * times out. A remote that simply has no such branch yet is not a failure: it
 * comes back as `remoteHead: undefined, behind: 0, ahead: 1`, since publishing
 * is the whole point of having a remote attached.
 */
export async function fetchAndCompare(repoPath: string, cfg: RemoteTarget): Promise<RemoteComparison> {
  const branch = await resolveBranch(repoPath, cfg);
  const trackingRef = trackingRefFor(cfg, branch);

  let remoteBranchExists = true;
  try {
    await runRemoteGit(repoPath, { ...cfg, branch }, (resolved) => [
      'fetch',
      resolved,
      `+refs/heads/${branch}:${trackingRef}`,
    ]);
  } catch (err) {
    if (!MISSING_REMOTE_REF_RE.test(err instanceof Error ? err.message : String(err))) throw err;
    remoteBranchExists = false;
  }

  const git = gitClient(repoPath);
  const head = (await git.revparse(['HEAD'])).trim();

  let remoteHead: string | undefined;
  if (remoteBranchExists) {
    try {
      remoteHead = (await git.revparse([trackingRef])).trim();
    } catch {
      // Fetch succeeded but wrote no such ref — same meaning as the fetch
      // having refused it: the branch is not on the remote.
      remoteHead = undefined;
    }
  }

  if (!remoteHead) return { head, ahead: 1, behind: 0, branch };
  if (remoteHead === head) return { head, remoteHead, ahead: 0, behind: 0, branch };

  const raw = await git.raw(['rev-list', '--left-right', '--count', `${head}...${remoteHead}`]);
  const [aheadStr, behindStr] = raw.trim().split(/\s+/);
  return { head, remoteHead, ahead: Number(aheadStr) || 0, behind: Number(behindStr) || 0, branch };
}

/**
 * `merge --ff-only` onto the already-fetched tracking ref. Never merges,
 * rebases or resets: if the fast-forward is not possible git refuses and the
 * error surfaces. Returns the new head.
 */
export async function fastForwardTo(repoPath: string, cfg: RemoteTarget): Promise<string> {
  const branch = await resolveBranch(repoPath, cfg);
  const git = gitClient(repoPath);
  await git.raw(['merge', '--ff-only', trackingRefFor(cfg, branch)]);
  return (await git.revparse(['HEAD'])).trim();
}

/** Publishes local `HEAD` to the remote branch. Plain fast-forward push; never forced. */
export async function pushCurrent(repoPath: string, cfg: RemoteTarget): Promise<void> {
  const branch = await resolveBranch(repoPath, cfg);
  await runRemoteGit(repoPath, { ...cfg, branch }, (resolved) => [
    'push',
    resolved,
    `HEAD:refs/heads/${branch}`,
  ]);
}

/**
 * `fetchAndCompare` plus the obvious action for each result. Divergence
 * performs no write of any kind — resolving it means rewriting somebody's
 * history, which is a human's call in both callers.
 */
export async function reconcileWithRemote(repoPath: string, cfg: RemoteTarget): Promise<ReconcileOutcome> {
  const cmp = await fetchAndCompare(repoPath, cfg);

  if (cmp.ahead > 0 && cmp.behind > 0) {
    return { state: 'diverged', head: cmp.head, ahead: cmp.ahead, behind: cmp.behind };
  }
  if (cmp.behind > 0) {
    const head = await fastForwardTo(repoPath, cfg);
    return { state: 'pulled', head, commits: cmp.behind };
  }
  if (cmp.ahead > 0) {
    await pushCurrent(repoPath, cfg);
    return { state: 'pushed', head: cmp.head, commits: cmp.ahead };
  }
  return { state: 'equal', head: cmp.head };
}
