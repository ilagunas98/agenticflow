import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  adoptRemote,
  InvalidRemoteUrlError,
  RemoteError,
  removeRemote,
  type RemoteTarget,
  scrubSecrets,
  setRemoteUrl,
  validateRemoteUrl,
  verifyRemote,
} from '../../git/remoteClient.js';
import { loopStartBlockedReason } from '../../orchestrator/loopLifecycle.js';
import { loadState } from '../../orchestrator/pipelineStore.js';
import * as paths from '../../projects/paths.js';
import {
  createProject,
  getProject,
  listProjects,
  ProjectAlreadyExistsError,
  ProjectNotFoundError,
  setProjectRemote,
} from '../../projects/projectStore.js';
import type { GitRemoteConfig, Project } from '../../projects/schemas.js';

const createProjectRemoteBody = z.object({
  url: z.string().min(1),
  branch: z.string().min(1).optional(),
  remoteName: z.string().min(1).optional(),
  autoPush: z.boolean().optional(),
  tokenEnvVar: z.string().min(1).optional(),
});

const createProjectBody = z.object({
  name: z.string().min(1),
  description: z.string().min(1),
  techStack: z.string().optional(),
  /** Optional: attach (and adopt, if it already has history) a git remote at creation time. */
  remote: createProjectRemoteBody.optional(),
});

/**
 * Attaches a remote to a freshly created (always-empty) project. Never throws —
 * a failed attach must not roll back `createProject`, so any failure is scrubbed
 * and returned to the caller as `remoteError` instead.
 */
async function attachRemoteOnCreate(
  projectId: string,
  input: z.infer<typeof createProjectRemoteBody>,
): Promise<{ remote?: GitRemoteConfig; remoteError?: string }> {
  const tokenEnvVar = input.tokenEnvVar;
  try {
    validateRemoteUrl(input.url, { tokenEnvVar });
    if (tokenEnvVar && !process.env[tokenEnvVar]) {
      throw new InvalidRemoteUrlError(
        `Environment variable ${tokenEnvVar} is not set — cannot authenticate to remote.`,
      );
    }

    const remoteName = input.remoteName ?? 'origin';
    const codeDirPath = paths.codeDir(projectId);

    const verify = await verifyRemote(codeDirPath, { url: input.url, remoteName, tokenEnvVar });
    if (!verify.reachable) {
      throw new RemoteError(verify.error ?? 'Remote is unreachable.', 'unreachable');
    }

    // The create form only collects a URL, so an unspecified branch must follow
    // the remote's own HEAD rather than assuming `main` — otherwise adopting a
    // `master` (or any non-`main`) repo dies on "couldn't find remote ref".
    const branch = input.branch ?? verify.defaultBranch ?? 'main';
    const target: RemoteTarget = { url: input.url, remoteName, branch, tokenEnvVar };

    // code/ is always empty immediately after createProject, so "adopt when the
    // remote has commits and code/ doesn't" simplifies to "adopt iff it has commits".
    if (verify.hasCommits) {
      await adoptRemote(codeDirPath, target);
    } else {
      await setRemoteUrl(codeDirPath, remoteName, input.url);
    }

    const remoteConfig: GitRemoteConfig = {
      url: input.url,
      remoteName,
      branch,
      autoPush: input.autoPush ?? false,
      tokenEnvVar,
      attachedAt: new Date().toISOString(),
    };
    await setProjectRemote(projectId, remoteConfig);
    return { remote: remoteConfig };
  } catch (err) {
    // Nothing is persisted on failure, so don't leave a half-attached remote in
    // code/.git/config that no `project.json` knows about (adoptRemote adds one
    // before it fetches). The project is brand new, so there is nothing else
    // this could be clobbering.
    await removeRemote(paths.codeDir(projectId), input.remoteName ?? 'origin').catch(() => undefined);
    const message = err instanceof Error ? err.message : String(err);
    return { remoteError: scrubSecrets(message, tokenEnvVar) };
  }
}

/**
 * A project plus its live pipeline status. `project.json` deliberately doesn't
 * store `currentStatus` — history.jsonl/state.json is the source of truth for
 * that, and duplicating it would give us two copies to drift apart — so the
 * dashboard's "which projects need me / which are free" view is composed here
 * at read time instead.
 */
async function summarize(project: Project) {
  const state = await loadState(project.id);
  const blockedReason = loopStartBlockedReason(project.id, state);
  return {
    ...project,
    currentStatus: state?.currentStatus ?? null,
    currentLoopId: state?.currentLoopId ?? null,
    awaitingReview: state?.currentStatus === 'awaiting_review',
    isRunning: state?.currentStatus === 'running',
    hasFailed: state?.currentStatus === 'failed' || state?.currentStatus === 'failed_interrupted',
    /** Free to take a new feature request right now. */
    canStartLoop: blockedReason === undefined,
    blockedReason,
    hasRemote: Boolean(project.remote),
  };
}

export async function projectsRoutes(app: FastifyInstance): Promise<void> {
  app.get('/', async () => {
    const projects = await listProjects();
    return Promise.all(projects.map(summarize));
  });

  app.post('/', async (request, reply) => {
    const body = createProjectBody.parse(request.body);
    let project: Project;
    try {
      project = await createProject(body);
    } catch (err) {
      if (err instanceof ProjectAlreadyExistsError) {
        throw app.httpErrors.conflict(err.message);
      }
      throw err;
    }

    reply.code(201);
    if (!body.remote) return project;

    // A failed attach is non-fatal — the project directory is not rolled back;
    // the caller gets 201 either way, with `remoteError` set on failure.
    const { remote, remoteError } = await attachRemoteOnCreate(project.id, body.remote);
    return { ...project, ...(remote ? { remote } : {}), ...(remoteError ? { remoteError } : {}) };
  });

  app.get('/:id', async (request) => {
    const { id } = request.params as { id: string };
    try {
      return await getProject(id);
    } catch (err) {
      if (err instanceof ProjectNotFoundError) {
        throw app.httpErrors.notFound(err.message);
      }
      throw err;
    }
  });
}
