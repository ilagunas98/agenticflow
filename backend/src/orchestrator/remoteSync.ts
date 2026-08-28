import { config } from '../config.js';
import { eventBus } from '../events/bus.js';
import { isClean } from '../git/gitClient.js';
import { pushToRemote, RemoteError, type RemoteTarget, scrubSecrets } from '../git/remoteClient.js';
import { BlockedPathsError, commitWorkingTree, type WorkingTreeCommitResult } from '../git/workingTreeCommit.js';
import * as paths from '../projects/paths.js';
import { getProject, recordRemotePush } from '../projects/projectStore.js';
import type { GitRemoteConfig } from '../projects/schemas.js';
import { logger } from '../utils/logger.js';

/**
 * Fire-and-forget auto-push, fired once a loop closes. Modeled exactly on
 * watcher/suggestionGenerator.ts's `triggerSuggestionScan`: synchronous
 * signature, the real work wrapped in a `void (async () => { ... })()` IIFE,
 * and the whole body inside a try/catch so a failure here can never throw
 * into, stall, or fail the pipeline stage that triggered it.
 */
export function triggerRemotePush(projectId: string, trigger: 'loop_completed'): void {
  void (async () => {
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
      // close, so `lastPush.error` is the only place it could surface.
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

      try {
        // Never force-push from the pipeline — force is a human-only action,
        // exposed only through POST /:id/remote/push { force: true }.
        const result = await pushToRemote(codeDirPath, target, { force: false });
        const lastPush: NonNullable<GitRemoteConfig['lastPush']> = {
          at: new Date().toISOString(),
          ok: true,
          sha: result.sha,
          branch: result.branch,
          trigger,
          pushed: result.pushed,
          dirty,
          ...(committed.committed
            ? {
                committed: {
                  sha: committed.sha as string,
                  message: committed.message as string,
                  fileCount: committed.fileCount as number,
                },
              }
            : {}),
        };
        await recordRemotePush(projectId, lastPush);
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
            committed: committed.committed,
          },
        });
      } catch (err) {
        const kind = err instanceof RemoteError ? err.kind : undefined;
        const scrubbed =
          err instanceof RemoteError
            ? scrubSecrets(err.message, remote.tokenEnvVar)
            : scrubSecrets(err instanceof Error ? err.message : String(err), remote.tokenEnvVar);
        const lastPush: NonNullable<GitRemoteConfig['lastPush']> = {
          at: new Date().toISOString(),
          ok: false,
          branch: target.branch,
          trigger,
          error: scrubbed,
        };
        // Record even the failing attempt so the UI can show why auto-push
        // didn't happen, without relying on the SSE event having been seen.
        await recordRemotePush(projectId, lastPush).catch(() => undefined);
        eventBus.publish({
          type: 'remote_push',
          projectId,
          data: { ok: false, trigger, branch: target.branch, error: scrubbed, kind },
        });
        logger.warn({ projectId, kind, err: scrubbed }, 'auto-push failed (non-fatal)');
      }
    } catch (err) {
      logger.warn({ projectId, err }, 'auto-push trigger failed (non-fatal)');
    }
  })();
}
