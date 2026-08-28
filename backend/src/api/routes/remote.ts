import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { eventBus } from '../../events/bus.js';
import { hasCommits, isClean } from '../../git/gitClient.js';
import {
  adoptRemote,
  currentBranch,
  InvalidRemoteUrlError,
  pushToRemote,
  RemoteError,
  type RemoteErrorKind,
  removeRemote,
  remoteStatus,
  type RemoteTarget,
  scrubSecrets,
  setRemoteUrl,
  validateRemoteUrl,
  verifyRemote,
} from '../../git/remoteClient.js';
import { BlockedPathsError, commitWorkingTree, type WorkingTreeCommitResult } from '../../git/workingTreeCommit.js';
import * as paths from '../../projects/paths.js';
import {
  clearProjectRemote,
  getProject,
  ProjectNotFoundError,
  recordRemotePush,
  setProjectRemote,
} from '../../projects/projectStore.js';
import type { GitRemoteConfig } from '../../projects/schemas.js';

// Mirrors the charset gitRemoteConfigSchema enforces, so an unsafe value is a
// 400 here rather than a ZodError escaping setProjectRemote as a 500 later.
const SAFE_REMOTE_NAME_RE = /^(?!-)[A-Za-z0-9._-]+$/;
const SAFE_BRANCH_NAME_RE = /^(?!-)[A-Za-z0-9._/-]+$/;

const putRemoteBody = z.object({
  url: z.string().min(1),
  branch: z.string().min(1).optional(),
  remoteName: z.string().min(1).optional(),
  autoPush: z.boolean().optional(),
  tokenEnvVar: z.string().min(1).optional(),
  verify: z.boolean().optional(),
});

const pushRemoteBody = z.object({ force: z.boolean().optional() }).default({});

function toRemoteTarget(remote: GitRemoteConfig): RemoteTarget {
  return { url: remote.url, remoteName: remote.remoteName, branch: remote.branch, tokenEnvVar: remote.tokenEnvVar };
}

/** Scrub every string that could carry a credential before it leaves this process. */
function scrubRemote(remote: GitRemoteConfig): GitRemoteConfig {
  return {
    ...remote,
    url: scrubSecrets(remote.url, remote.tokenEnvVar),
    lastPush: remote.lastPush
      ? {
          ...remote.lastPush,
          error: remote.lastPush.error ? scrubSecrets(remote.lastPush.error, remote.tokenEnvVar) : remote.lastPush.error,
        }
      : remote.lastPush,
  };
}

/** `non-fast-forward`/`no-commits` are conflicts the caller can resolve locally; everything else is upstream. */
function statusCodeForKind(kind: RemoteErrorKind): number {
  return kind === 'non-fast-forward' || kind === 'no-commits' ? 409 : 502;
}

async function requireProject(app: FastifyInstance, id: string) {
  try {
    return await getProject(id);
  } catch (err) {
    if (err instanceof ProjectNotFoundError) throw app.httpErrors.notFound(err.message);
    throw err;
  }
}

/**
 * Per-project git remote (GitHub etc.) configuration, push, and adopt. Mounted
 * under the existing `/api/projects` prefix. Route handlers here only read/write
 * `project.json` (via projectStore's remote helpers) and touch the local `code/`
 * git remote config — never `state.json`/`history.jsonl`.
 */
export async function remoteRoutes(app: FastifyInstance): Promise<void> {
  /**
   * The GUI polls this, so an unconfigured project is a normal 200 response
   * (`{ configured: false }`), not a 404.
   */
  app.get('/:id/remote', async (request) => {
    const { id } = request.params as { id: string };
    const { refresh } = request.query as { refresh?: string };
    const project = await requireProject(app, id);
    if (!project.remote) return { configured: false };

    const target = toRemoteTarget(project.remote);
    const status = await remoteStatus(paths.codeDir(id), target, { fetch: refresh === 'true' });
    return { configured: true, remote: scrubRemote(project.remote), status };
  });

  app.put('/:id/remote', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = putRemoteBody.parse(request.body);
    const project = await requireProject(app, id);
    const codeDirPath = paths.codeDir(id);

    try {
      validateRemoteUrl(body.url, { tokenEnvVar: body.tokenEnvVar });
    } catch (err) {
      if (err instanceof InvalidRemoteUrlError) throw app.httpErrors.badRequest(err.message);
      throw err;
    }

    if (body.tokenEnvVar && !process.env[body.tokenEnvVar]) {
      throw app.httpErrors.badRequest(
        `Environment variable ${body.tokenEnvVar} is not set — cannot authenticate to remote.`,
      );
    }

    const remoteName = body.remoteName ?? 'origin';
    if (!SAFE_REMOTE_NAME_RE.test(remoteName)) {
      throw app.httpErrors.badRequest(`Unsafe remote name: ${JSON.stringify(remoteName)}`);
    }

    const shouldVerify = body.verify ?? true;
    let defaultBranch: string | undefined;
    if (shouldVerify) {
      const result = await verifyRemote(codeDirPath, { url: body.url, remoteName, tokenEnvVar: body.tokenEnvVar });
      if (!result.reachable) {
        reply.code(502);
        return { error: result.error ?? 'Remote is unreachable.', kind: 'unreachable' as RemoteErrorKind };
      }
      defaultBranch = result.defaultBranch;
    }

    // Resolution order: what the caller asked for, else the local branch (a
    // project with history keeps publishing under its own branch name), else
    // the remote's own HEAD — which matters for a still-empty code/, where
    // assuming `main` would break adopt/push against a `master` remote.
    // Note `branch` may come from currentBranch(), so a local branch whose name
    // is git-legal but outside our charset is rejected here too, not deeper down.
    const branch = body.branch ?? (await currentBranch(codeDirPath)) ?? defaultBranch ?? 'main';
    if (!SAFE_BRANCH_NAME_RE.test(branch)) {
      throw app.httpErrors.badRequest(`Unsafe branch name: ${JSON.stringify(branch)}`);
    }
    const target: RemoteTarget = { url: body.url, remoteName, branch, tokenEnvVar: body.tokenEnvVar };

    // Renaming the remote (origin -> upstream, say) would otherwise leave the
    // old entry behind in code/.git/config, still pointing at this URL.
    const previousName = project.remote?.remoteName;
    if (previousName && previousName !== remoteName) {
      await removeRemote(codeDirPath, previousName);
    }
    await setRemoteUrl(codeDirPath, remoteName, body.url);

    // Re-attaching the *same* remote (the GUI's Edit flow, e.g. just toggling
    // autoPush) keeps the last-push record, so the panel doesn't lose its
    // history over a settings change. A changed url/branch/name is a different
    // publish target, so the old outcome would be misleading — drop it.
    const sameTarget =
      project.remote?.url === body.url &&
      project.remote?.remoteName === remoteName &&
      project.remote?.branch === branch;
    const remoteConfig: GitRemoteConfig = {
      url: body.url,
      remoteName,
      branch,
      autoPush: body.autoPush ?? false,
      tokenEnvVar: body.tokenEnvVar,
      attachedAt: new Date().toISOString(),
      ...(sameTarget && project.remote?.lastPush ? { lastPush: project.remote.lastPush } : {}),
    };
    await setProjectRemote(id, remoteConfig);

    const status = await remoteStatus(codeDirPath, target, { fetch: false });
    return { configured: true, remote: scrubRemote(remoteConfig), status };
  });

  app.delete('/:id/remote', async (request, reply) => {
    const { id } = request.params as { id: string };
    const project = await requireProject(app, id);
    // Only ever remove a remote this app attached: an unconfigured project may
    // still have an `origin` that arrived some other way (a manual `git remote
    // add` inside code/, say), and detach must not silently delete that.
    if (project.remote) {
      await removeRemote(paths.codeDir(id), project.remote.remoteName);
    }
    await clearProjectRemote(id);
    reply.code(204);
    return null;
  });

  app.post('/:id/remote/push', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = pushRemoteBody.parse(request.body ?? {});
    const project = await requireProject(app, id);
    if (!project.remote) throw app.httpErrors.conflict('No remote configured for this project.');

    const remote = project.remote;
    const target = toRemoteTarget(remote);
    const codeDirPath = paths.codeDir(id);
    const dirty = !(await isClean(codeDirPath));

    // Commit whatever is dirty first, so "Push now" publishes the work the
    // user can see rather than only the commits the pipeline made. A blocked
    // credential aborts the push outright (409) and is deliberately NOT
    // recorded as a failed push — nothing was attempted against the remote.
    let committed: WorkingTreeCommitResult;
    try {
      committed = await commitWorkingTree(id);
    } catch (err) {
      if (err instanceof BlockedPathsError) {
        reply.code(409);
        return { error: err.message, kind: 'blocked-paths' as const, blocked: err.blocked };
      }
      throw err;
    }

    try {
      const result = await pushToRemote(codeDirPath, target, { force: body.force ?? false });
      const lastPush: NonNullable<GitRemoteConfig['lastPush']> = {
        at: new Date().toISOString(),
        ok: true,
        sha: result.sha,
        branch: result.branch,
        trigger: 'manual',
        pushed: result.pushed,
        // The tree as it was *before* the auto-commit: `dirty: true` with a
        // commit recorded means "there was loose work, and it went out".
        dirty,
        ...(committed.committed
          ? { committed: { sha: committed.sha as string, message: committed.message as string, fileCount: committed.fileCount as number } }
          : {}),
      };
      await recordRemotePush(id, lastPush);
      eventBus.publish({
        type: 'remote_push',
        projectId: id,
        data: {
          ok: true,
          trigger: 'manual',
          branch: result.branch,
          sha: result.sha,
          pushed: result.pushed,
          dirty,
          committed: committed.committed,
        },
      });
      return {
        pushed: result.pushed,
        sha: result.sha,
        branch: result.branch,
        dirty,
        committed: committed.committed,
        commitSha: committed.sha,
        commitMessage: committed.message,
        commitFileCount: committed.fileCount,
        commitSkipped: committed.skipped,
      };
    } catch (err) {
      if (err instanceof RemoteError) {
        const scrubbed = scrubSecrets(err.message, remote.tokenEnvVar);
        const lastPush: NonNullable<GitRemoteConfig['lastPush']> = {
          at: new Date().toISOString(),
          ok: false,
          branch: target.branch,
          trigger: 'manual',
          error: scrubbed,
        };
        await recordRemotePush(id, lastPush);
        eventBus.publish({
          type: 'remote_push',
          projectId: id,
          data: { ok: false, trigger: 'manual', branch: target.branch, error: scrubbed, kind: err.kind },
        });
        reply.code(statusCodeForKind(err.kind));
        return { error: scrubbed, kind: err.kind };
      }
      throw err;
    }
  });

  /** Bootstraps a brand-new project onto an existing remote's history. */
  app.post('/:id/remote/adopt', async (request, reply) => {
    const { id } = request.params as { id: string };
    const project = await requireProject(app, id);
    if (!project.remote) throw app.httpErrors.conflict('No remote configured for this project.');

    const codeDirPath = paths.codeDir(id);
    if (await hasCommits(codeDirPath)) {
      throw app.httpErrors.conflict('code/ already has commits; adopt only applies to an empty repository.');
    }

    const remote = project.remote;
    const target = toRemoteTarget(remote);
    try {
      await adoptRemote(codeDirPath, target);
    } catch (err) {
      if (err instanceof RemoteError) {
        const scrubbed = scrubSecrets(err.message, remote.tokenEnvVar);
        reply.code(statusCodeForKind(err.kind));
        return { error: scrubbed, kind: err.kind };
      }
      throw err;
    }

    const status = await remoteStatus(codeDirPath, target, { fetch: false });
    return { configured: true, remote: scrubRemote(remote), status };
  });
}
