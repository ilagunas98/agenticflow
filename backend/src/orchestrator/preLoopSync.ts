import { hasCommits, isCleanReadOnly } from '../git/gitClient.js';
import { RemoteError, type RemoteTarget, scrubSecrets } from '../git/remoteClient.js';
import { fastForwardTo, fetchAndCompare, pushCurrent } from '../git/remoteReconcile.js';
import * as paths from '../projects/paths.js';
import { getProject } from '../projects/projectStore.js';
import { logger } from '../utils/logger.js';
import { LoopLifecycleError } from './errors.js';

/**
 * Loop start is the one moment a project's `code/` tree can be safely moved:
 * no stage owns it, nothing has been mutated yet, and any work it is about to
 * produce has not been planned — let alone paid for.
 *
 * Without this, `code/` is push-only. `remoteSync.ts`'s `triggerRemotePush`
 * sends it *up* at loop close and nothing in the running app ever brings it
 * *down*, so the moment a human commits and pushes from the server's own
 * checkout, `code/` is permanently behind and its next auto-push is guaranteed
 * to fail `non-fast-forward` — a one-way ratchet whose failure surfaces only
 * after a whole loop has been planned, designed, implemented and billed.
 *
 * So: reconcile here, and refuse to start a loop that would build on a base it
 * cannot publish from. Like `mirrorSync`, nothing here merges, rebases or
 * force-pushes; genuine divergence is reported and left for a human.
 */

export type PreLoopSyncErrorKind =
  | 'diverged'
  | 'dirty-behind'
  | 'unreachable'
  | 'auth'
  | 'timeout'
  | 'unknown';

/**
 * Extends `LoopLifecycleError` (from `errors.ts`, not from `loopLifecycle.ts`,
 * which imports *this* module — see that module's docstring) so that
 * `handlePipelineError`'s existing `instanceof LoopLifecycleError` branch turns
 * it into a 409 with no route changes at all.
 */
export class PreLoopSyncError extends LoopLifecycleError {
  constructor(
    message: string,
    readonly kind: PreLoopSyncErrorKind,
  ) {
    super(message, 409);
    this.name = 'PreLoopSyncError';
  }
}

function short(sha: string): string {
  return sha.slice(0, 7);
}

/**
 * Reconciles `code/` with the project's remote, or throws `PreLoopSyncError`
 * explaining why the loop must not start.
 *
 * | `code/` vs its remote          | Result                          |
 * |--------------------------------|---------------------------------|
 * | no `remote` block              | skip entirely, no network call  |
 * | no commits yet                 | skip (`adoptRemote` owns bootstrap) |
 * | equal                          | start loop                      |
 * | behind, tree clean             | fast-forward, start loop        |
 * | behind, tree dirty             | **block** (`dirty-behind`)      |
 * | ahead                          | push, start loop                |
 * | ahead, push fails              | **block**                       |
 * | diverged                       | **block** (`diverged`)          |
 * | unreachable / auth / timeout   | **block**                       |
 *
 * "Ahead" is deliberately not fatal: it is not a divergence, a plain
 * fast-forward push resolves it completely, and treating it as fatal would
 * fire on the benign case where the previous loop's close-of-loop push merely
 * timed out — which this also self-heals.
 *
 * There is no kill switch and no per-call override, on the grounds that a
 * check which can be waived is a check that will be waived at exactly the
 * wrong moment. The only in-app escape is `DELETE /:id/remote`.
 */
export async function ensureCodeLevelWithRemote(projectId: string): Promise<void> {
  const project = await getProject(projectId);
  if (!project.remote) return;

  const codeDir = paths.codeDir(projectId);
  // An empty `code/` has nothing to compare and no HEAD to resolve. Seeding it
  // from a remote that already has history is `adoptRemote`'s job, done at
  // attach time; this is not the place to duplicate it.
  if (!(await hasCommits(codeDir))) return;

  const remote = project.remote;
  const target: RemoteTarget = {
    url: remote.url,
    remoteName: remote.remoteName,
    branch: remote.branch,
    tokenEnvVar: remote.tokenEnvVar,
  };
  const ref = `${remote.remoteName ?? 'origin'}/${remote.branch ?? 'the remote branch'}`;

  try {
    const cmp = await fetchAndCompare(codeDir, target);

    if (cmp.ahead > 0 && cmp.behind > 0) {
      throw new PreLoopSyncError(
        `code/ has diverged from ${ref} (${cmp.ahead} ahead, ${cmp.behind} behind) and cannot ` +
          `be fast-forwarded. Local ${short(cmp.head)}, remote ${short(cmp.remoteHead as string)}. ` +
          `Reconcile it by hand, or detach the remote.`,
        'diverged',
      );
    }

    if (cmp.behind > 0) {
      // Cleanliness is consulted *only* here: if `code/` is equal or ahead,
      // uncommitted work is harmless — `commitWorkingTree` picks it up at loop
      // close. It only matters when a fast-forward has to write the tree.
      // Read with `isCleanReadOnly` (`--no-optional-locks`), never plain
      // `isClean`, so the check cannot take `index.lock` and collide with a
      // foreground write.
      if (!(await isCleanReadOnly(codeDir))) {
        throw new PreLoopSyncError(
          `code/ is ${cmp.behind} commit(s) behind ${ref} and has uncommitted changes, so it ` +
            `cannot be fast-forwarded onto ${short(cmp.remoteHead as string)}. Commit or discard ` +
            `them, then start the loop again.`,
          'dirty-behind',
        );
      }
      const head = await fastForwardTo(codeDir, target);
      logger.info({ projectId, ref, head, commits: cmp.behind }, 'pre-loop sync: fast-forwarded code/');
      return;
    }

    if (cmp.ahead > 0) {
      await pushCurrent(codeDir, target);
      logger.info({ projectId, ref, head: cmp.head, commits: cmp.ahead }, 'pre-loop sync: pushed code/');
      return;
    }

    logger.debug({ projectId, ref, head: cmp.head }, 'pre-loop sync: code/ already level');
  } catch (err) {
    if (err instanceof PreLoopSyncError) throw err;
    if (err instanceof RemoteError) {
      throw new PreLoopSyncError(
        `code/ could not be reconciled with ${ref} before starting the loop: ` +
          `${scrubSecrets(err.message, remote.tokenEnvVar)}`,
        err.kind === 'unreachable' || err.kind === 'auth' || err.kind === 'timeout' ? err.kind : 'unknown',
      );
    }
    throw new PreLoopSyncError(
      `code/ could not be reconciled with ${ref} before starting the loop: ` +
        `${scrubSecrets(err instanceof Error ? err.message : String(err), remote.tokenEnvVar)}`,
      'unknown',
    );
  }
}
