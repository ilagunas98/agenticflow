import { config } from '../config.js';
import { eventBus } from '../events/bus.js';
import { isClean } from '../git/gitClient.js';
import {
  classifyGitError,
  isRetryablePushError,
  pushToRemote,
  RemoteError,
  type RemoteTarget,
  scrubSecrets,
} from '../git/remoteClient.js';
import { BlockedPathsError, commitWorkingTree, type WorkingTreeCommitResult } from '../git/workingTreeCommit.js';
import * as paths from '../projects/paths.js';
import { getProject, projectExists, recordRemotePush } from '../projects/projectStore.js';
import type { GitRemoteConfig } from '../projects/schemas.js';
import { logger } from '../utils/logger.js';

/**
 * `min(baseMs * 2^(attempt-1), maxMs)` for `attempt` starting at 1 (the
 * first retry, i.e. after the first failed attempt). No jitter: this is a
 * deliberate simplification, not an oversight — the only caller is a single
 * background retry loop for one project's push, not a fleet of clients
 * capable of stampeding a shared endpoint, so the usual thundering-herd
 * rationale for jitter doesn't apply here.
 */
export function computeBackoffDelayMs(attempt: number, baseMs: number, maxMs: number): number {
  return Math.min(baseMs * 2 ** (attempt - 1), maxMs);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Fire-and-forget auto-push, fired once a loop closes. Modeled exactly on
 * watcher/suggestionGenerator.ts's `triggerSuggestionScan`: synchronous
 * signature, the real work wrapped in a `void (async () => { ... })()` IIFE,
 * and the whole body inside a try/catch so a failure here can never throw
 * into, stall, or fail the pipeline stage that triggered it.
 *
 * The push attempt itself is retried with bounded exponential backoff, but
 * only for *transient* failures (timeout / rate-limited / server-error — see
 * git/remoteClient.ts's isRetryablePushError). `commitWorkingTree` runs
 * exactly once, before any retry loop — re-running it per attempt would risk
 * re-committing or re-evaluating the blocked-paths guard against a tree a
 * previous attempt may have already altered via a partial push side effect,
 * and there is nothing to gain: once committed, the same commit is what
 * every retried push attempt sends.
 *
 * Returns the settlement `Promise` (never rejects — every error path is
 * swallowed internally) so a caller that needs the push to have actually
 * finished before starting something else — `completeStage`'s ordering
 * against `triggerMirrorSync` is the one case that does — can `await` it
 * without turning this into a blocking call for every other caller, which
 * fires it and ignores the return exactly as before.
 */
export function triggerRemotePush(projectId: string, trigger: 'loop_completed'): Promise<void> {
  return (async () => {
    try {
      const project = await getProject(projectId);
      if (!config.autoPushEnabled || !project.remote?.autoPush) return;

      const remote = project.remote;
      const target: RemoteTarget = {
        url: remote.url,
        remoteName: remote.remoteName,
        branch: remote.branch,
        tokenEnvVar: remote.tokenEnvVar,
      };
      const codeDirPath = paths.codeDir(projectId);

      // Read before the push, mirroring the manual route: a push never
      // includes uncommitted work, so recording it is how the UI explains an
      // auto-push that published less than the user expected.
      const dirty = !(await isClean(codeDirPath));

      // Same commit-then-push as the manual route. A blocked credential here
      // aborts the auto-push and IS recorded as a failed push, unlike the
      // manual route's 409 — nobody is watching an HTTP response at loop
      // close, so `lastPush.error` is the only place it could surface. Runs
      // exactly once, before the retry loop below.
      let committed: WorkingTreeCommitResult = { committed: false };
      try {
        committed = await commitWorkingTree(projectId);
      } catch (err) {
        if (err instanceof BlockedPathsError) {
          const lastPush: NonNullable<GitRemoteConfig['lastPush']> = {
            at: new Date().toISOString(),
            ok: false,
            branch: target.branch,
            trigger,
            error: err.message,
          };
          await recordRemotePush(projectId, lastPush).catch(() => undefined);
          eventBus.publish({
            type: 'remote_push',
            projectId,
            data: { ok: false, trigger, branch: target.branch, error: err.message, kind: 'blocked-paths' },
          });
          logger.warn({ projectId, blocked: err.blocked }, 'auto-push aborted: credential-shaped paths (non-fatal)');
          return;
        }
        throw err;
      }

      const committedFields = committed.committed
        ? {
            committed: {
              sha: committed.sha as string,
              message: committed.message as string,
              fileCount: committed.fileCount as number,
            },
          }
        : {};

      const maxAttempts = config.remotePushRetryMaxRetries + 1;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        // Re-checked every iteration (not just once up front) — a retry loop
        // can span several backoff sleeps, and the project may be deleted
        // out from under it mid-retry.
        if (!(await projectExists(projectId))) return;

        try {
          // Never force-push from the pipeline — force is a human-only
          // action, exposed only through POST /:id/remote/push { force: true }.
          const result = await pushToRemote(codeDirPath, target, { force: false });
          const lastPush: NonNullable<GitRemoteConfig['lastPush']> = {
            at: new Date().toISOString(),
            ok: true,
            sha: result.sha,
            branch: result.branch,
            trigger,
            pushed: result.pushed,
            dirty,
            attempts: attempt,
            ...committedFields,
          };
          await recordRemotePush(projectId, lastPush).catch(() => undefined);
          eventBus.publish({
            type: 'remote_push',
            projectId,
            data: {
              ok: true,
              trigger,
              branch: result.branch,
              sha: result.sha,
              pushed: result.pushed,
              dirty,
              attempts: attempt,
              committed: committed.committed,
            },
          });
          return;
        } catch (err) {
          const kind = err instanceof RemoteError ? err.kind : classifyGitError(extractMessage(err));
          const scrubbed =
            err instanceof RemoteError
              ? scrubSecrets(err.message, remote.tokenEnvVar)
              : scrubSecrets(extractMessage(err), remote.tokenEnvVar);

          const isLastAttempt = attempt >= maxAttempts;
          const retryable = isRetryablePushError(kind) && !isLastAttempt;

          const lastPush: NonNullable<GitRemoteConfig['lastPush']> = {
            at: new Date().toISOString(),
            ok: false,
            branch: target.branch,
            trigger,
            error: scrubbed,
            dirty,
            attempts: attempt,
            kind,
            ...(retryable ? { retrying: true } : {}),
            ...committedFields,
          };
          // Record even a failing/interim attempt so the UI can show why
          // auto-push hasn't happened yet, without relying on the SSE event
          // having been seen.
          await recordRemotePush(projectId, lastPush).catch(() => undefined);
          eventBus.publish({
            type: 'remote_push',
            projectId,
            data: {
              ok: false,
              trigger,
              branch: target.branch,
              error: scrubbed,
              kind,
              dirty,
              attempts: attempt,
              ...(retryable ? { retrying: true } : {}),
            },
          });

          if (retryable) {
            logger.warn(
              { projectId, kind, attempt, maxAttempts, err: scrubbed },
              'auto-push failed (transient, retrying)',
            );
            await sleep(
              computeBackoffDelayMs(attempt, config.remotePushRetryBaseDelayMs, config.remotePushRetryMaxDelayMs),
            );
            continue;
          }

          logger.warn({ projectId, kind, attempt, maxAttempts, err: scrubbed }, 'auto-push failed (non-fatal)');
          return;
        }
      }
    } catch (err) {
      logger.warn({ projectId, err }, 'auto-push trigger failed (non-fatal)');
    }
  })();
}

function extractMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
