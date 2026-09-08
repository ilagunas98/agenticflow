import fs from 'node:fs/promises';
import simpleGit from 'simple-git';
import { ensureCommitIdentity } from '../git/gitClient.js';
import { scrubSecrets, validateRemoteUrl } from '../git/remoteClient.js';
import { slugify } from '../utils/ids.js';
import { writeFileAtomic } from '../utils/atomicFile.js';
import { logger } from '../utils/logger.js';
import * as paths from './paths.js';
import { type GitRemoteConfig, gitRemoteConfigSchema, type Project, projectSchema } from './schemas.js';

export class ProjectNotFoundError extends Error {
  constructor(projectId: string) {
    super(`Project not found: ${projectId}`);
    this.name = 'ProjectNotFoundError';
  }
}

export class ProjectAlreadyExistsError extends Error {
  constructor(projectId: string) {
    super(`Project already exists: ${projectId}`);
    this.name = 'ProjectAlreadyExistsError';
  }
}

export class ProjectRemoteNotConfiguredError extends Error {
  constructor(projectId: string) {
    super(`Project has no remote configured: ${projectId}`);
    this.name = 'ProjectRemoteNotConfiguredError';
  }
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

export async function createProject(input: {
  name: string;
  description: string;
  techStack?: string;
  /**
   * Optional remote to attach once `code/` exists. Deliberately NOT applied
   * here: `git init` (below) must complete first, and attaching goes through
   * git/remoteClient.ts's validateRemoteUrl + verifyRemote/adoptRemote, then
   * `setProjectRemote`. This field only exists so a single `POST /projects`
   * payload can carry both — the route layer reads it back off its own input
   * and calls those helpers itself after `createProject` resolves; it is
   * ignored here and never lands in the written `project.json`.
   */
  remote?: {
    url: string;
    branch?: string;
    remoteName?: string;
    autoPush?: boolean;
    tokenEnvVar?: string;
  };
}): Promise<Project> {
  const id = slugify(input.name);
  if (await pathExists(paths.projectDir(id))) {
    throw new ProjectAlreadyExistsError(id);
  }

  const project: Project = {
    id,
    name: input.name,
    description: input.description,
    techStack: input.techStack,
    createdAt: new Date().toISOString(),
    currentLoop: 0,
    currentStage: 'IDEATION',
  };

  await fs.mkdir(paths.projectDir(id), { recursive: true });
  await fs.mkdir(paths.pipelineDir(id), { recursive: true });
  await fs.mkdir(paths.ideationDir(id), { recursive: true });
  await fs.mkdir(paths.loopsDir(id), { recursive: true });
  await fs.mkdir(paths.knowledgeDir(id), { recursive: true });
  await fs.mkdir(paths.codeDir(id), { recursive: true });
  await fs.mkdir(paths.watcherDir(id), { recursive: true });
  await fs.mkdir(paths.claudeSessionsDir(id), { recursive: true });

  await fs.writeFile(paths.projectJsonPath(id), JSON.stringify(project, null, 2), 'utf8');
  await fs.writeFile(
    paths.knowledgeJsonlPath(id),
    '',
    { flag: 'a' },
  );
  await fs.writeFile(
    paths.knowledgeIndexPath(id),
    '# Knowledge Index\n\nNo learnings recorded yet.\n',
    'utf8',
  );
  // Placeholder only. The real map is built on first use by ensureRepoMap and
  // refreshed by the repo-map generator; seeding it here just means the file
  // always exists, exactly as the knowledge index does.
  await fs.writeFile(
    paths.repoMapPath(id),
    '# Repository map\n\nThe repository is empty — no tracked files yet.\n',
    'utf8',
  );

  const git = simpleGit(paths.codeDir(id));
  await git.init();
  // Set a repo-local identity so commits work even when the host has no
  // global git user configured (e.g. a fresh server deployment). Shared with
  // every other commit path so the identity can only ever be defined once.
  await ensureCommitIdentity(paths.codeDir(id));
  logger.info({ projectId: id }, 'project created');
  return project;
}

/**
 * Removes a project's entire directory. Irreversible.
 *
 * Deliberately a recursive removal of `projectDir` rather than an enumeration of
 * the paths in paths.ts: enumerating would miss `code/.git`, `code/.claude/agents`,
 * every `loops/loop-NNNN/` subtree, and any stray sibling a stage left behind.
 * The directory is the unit of ownership — `createProject` builds it, this
 * removes it. The caller is responsible for every guard; by the time this runs,
 * refusing is no longer possible.
 */
export async function deleteProject(projectId: string): Promise<void> {
  // `maxRetries`/`retryDelay` because a recursive removal races the app's own
  // fire-and-forget background work: the suggestion scan, the repo-map refresh
  // and an in-flight push retry all keep writing under this directory after the
  // 409-while-running guard has let the delete through, and a file created
  // between rmdir's readdir and its unlink surfaces as ENOTEMPTY. Node retries
  // exactly that class (EBUSY/EMFILE/ENFILE/ENOTEMPTY/EPERM) with a linear
  // backoff, which is enough for a background write that is already finishing.
  await fs.rm(paths.projectDir(projectId), {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 100,
  });
}

export async function getProject(projectId: string): Promise<Project> {
  if (!(await pathExists(paths.projectJsonPath(projectId)))) {
    throw new ProjectNotFoundError(projectId);
  }
  const raw = await fs.readFile(paths.projectJsonPath(projectId), 'utf8');
  return projectSchema.parse(JSON.parse(raw));
}

export async function saveProject(project: Project): Promise<void> {
  // Atomic (temp + rename): project.json is rewritten by fire-and-forget
  // background work — auto-push and each of its retry attempts, most of all —
  // while routes and the GUI read it, and a truncate-then-stream overwrite lets
  // a reader catch it half-written. See utils/atomicFile.ts.
  await writeFileAtomic(paths.projectJsonPath(project.id), JSON.stringify(project, null, 2));
}

// --- Remote config mutators ---
// Each re-reads project.json immediately before writing it back, rather than
// mutating a `Project` the caller may have fetched earlier, so an unrelated
// concurrent write (e.g. currentStage advancing) isn't clobbered by a stale
// copy. This is a best-effort narrowing of the race, not a lock.

export async function setProjectRemote(
  projectId: string,
  remote: GitRemoteConfig,
): Promise<Project> {
  // Enforce the schema (incl. the remoteName/branch argv-safe charset) and
  // the credential-free-URL invariant here, at the single point every
  // caller must funnel through to persist a remote — never trust a caller
  // to have validated first. `getProject`'s own `projectSchema.parse` would
  // catch a bad shape on next *read*, but that's too late: this is the
  // write path, and a bad/credentialed URL must never touch disk at all.
  const validated = gitRemoteConfigSchema.parse(remote);
  validateRemoteUrl(validated.url, { tokenEnvVar: validated.tokenEnvVar });

  const project = await getProject(projectId);
  const updated: Project = { ...project, remote: validated };
  await saveProject(updated);
  return updated;
}

export async function clearProjectRemote(projectId: string): Promise<Project> {
  const project = await getProject(projectId);
  const { remote: _remote, ...rest } = project;
  const updated: Project = rest;
  await saveProject(updated);
  return updated;
}

export async function recordRemotePush(
  projectId: string,
  lastPush: NonNullable<GitRemoteConfig['lastPush']>,
): Promise<Project> {
  const project = await getProject(projectId);
  if (!project.remote) {
    throw new ProjectRemoteNotConfiguredError(projectId);
  }
  // `lastPush.error` normally arrives already scrubbed (callers construct it
  // from a caught RemoteError via scrubSecrets themselves), but this helper
  // must not rely on that: re-scrub here so a caller that forgets can never
  // land a credential in project.json.
  const scrubbedLastPush = {
    ...lastPush,
    error: lastPush.error ? scrubSecrets(lastPush.error, project.remote.tokenEnvVar) : lastPush.error,
  };
  const updated: Project = { ...project, remote: { ...project.remote, lastPush: scrubbedLastPush } };
  await saveProject(updated);
  return updated;
}

/**
 * Records the outcome of an Autonomous Mode PR attempt
 * (orchestrator/autonomousPullRequest.ts) — mirrors `recordRemotePush`
 * exactly: re-read project.json immediately before writing it back (rather
 * than trusting a `Project` the caller fetched earlier), and re-scrub
 * `error` here too so a caller that forgets can never land a credential in
 * project.json.
 */
export async function recordPullRequest(
  projectId: string,
  lastPullRequest: NonNullable<GitRemoteConfig['lastPullRequest']>,
): Promise<Project> {
  const project = await getProject(projectId);
  if (!project.remote) {
    throw new ProjectRemoteNotConfiguredError(projectId);
  }
  const scrubbedLastPullRequest = {
    ...lastPullRequest,
    error: lastPullRequest.error
      ? scrubSecrets(lastPullRequest.error, project.remote.tokenEnvVar)
      : lastPullRequest.error,
  };
  const updated: Project = {
    ...project,
    remote: { ...project.remote, lastPullRequest: scrubbedLastPullRequest },
  };
  await saveProject(updated);
  return updated;
}

export async function listProjects(): Promise<Project[]> {
  const root = paths.projectsRoot();
  if (!(await pathExists(root))) return [];
  const entries = await fs.readdir(root, { withFileTypes: true });
  const projects: Project[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      projects.push(await getProject(entry.name));
    } catch (err) {
      logger.warn({ projectId: entry.name, err }, 'skipping unreadable project directory');
    }
  }
  return projects.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export async function projectExists(projectId: string): Promise<boolean> {
  return pathExists(paths.projectJsonPath(projectId));
}
