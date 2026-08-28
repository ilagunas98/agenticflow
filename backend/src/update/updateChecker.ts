import fs from 'node:fs/promises';
import path from 'node:path';
import { gitClient, isClean } from '../git/gitClient.js';
import { type RemoteTarget, runRemoteGit, scrubSecrets } from '../git/remoteClient.js';

/**
 * The read-only half of the app's self-update: what does the update source have
 * that the checkout the server runs from doesn't, and is it safe to take.
 *
 * Deliberately shaped like `orchestrator/syncMirror` — explicit options, no
 * `config` read, never throws into its caller — so it can be tested offline
 * against local bare repos, and so the automatic mirror path and this
 * human-gated path can't drift apart in how they read the same two repos.
 *
 * It only ever *reads*. Fetching writes a tracking ref and nothing else: the
 * working tree, the index, and the branch pointer are untouched, so a check is
 * safe to run on a poll from a browser tab.
 */

export type UpdateBlocker =
  | 'disabled' // updates turned off, or no repo configured
  | 'unavailable' // the path isn't there, or isn't a git repo
  | 'no-remote' // nothing to update from
  | 'dirty' // uncommitted work in the checkout being updated
  | 'diverged' // both sides moved; needs a human
  | 'stage-running'; // a Claude stage is mid-run and a restart would kill it

export interface UpdateCommit {
  sha: string;
  shortSha: string;
  subject: string;
  body: string;
  author: string;
  date: string;
}

export interface UpdateCheck {
  available: boolean;
  behind: number;
  ahead: number;
  currentSha: string;
  targetSha?: string;
  commits: UpdateCommit[];
  files: string[];
  depsChanged: boolean;
  dirty: boolean;
  diverged: boolean;
  blockers: UpdateBlocker[];
  branch: string;
  remoteName: string;
  checkedAt: string;
  fetchError?: string;
}

export interface UpdateCheckOptions {
  repoPath: string;
  branch: string;
  remoteName?: string;
  tokenEnvVar?: string;
}

// A change to any manifest or lockfile means the verified tree's dependencies
// are not the ones currently installed, so the update needs an install step and
// verifying against the live node_modules would be lying.
const DEPENDENCY_FILE_RE = /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json)$/;

/** Fields git can't sensibly separate with a delimiter that could appear in a message. */
const LOG_FORMAT = '%H%x00%an%x00%aI%x00%s%x00%b%x01';

/**
 * A token only ever authenticates an http(s) remote — `validateRemoteUrl`
 * rejects the pairing outright for ssh, scp-style, and filesystem remotes. The
 * mirror's `MIRROR_TOKEN_ENV_VAR` is configured once for the GitHub remote it
 * normally uses, so without this, pointing the same server at an ssh or local
 * remote would make every check fail validation and report "no update
 * available" forever, with the reason buried in `fetchError`.
 */
function applicableToken(url: string, tokenEnvVar: string | undefined): string | undefined {
  return tokenEnvVar && /^https?:\/\//i.test(url) ? tokenEnvVar : undefined;
}

async function isGitRepo(repoPath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(path.join(repoPath, '.git'));
    return stat.isDirectory() || stat.isFile();
  } catch {
    return false;
  }
}

function emptyCheck(opts: UpdateCheckOptions, blockers: UpdateBlocker[], extra: Partial<UpdateCheck> = {}): UpdateCheck {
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
    blockers,
    branch: opts.branch,
    remoteName: opts.remoteName ?? 'origin',
    checkedAt: new Date().toISOString(),
    ...extra,
  };
}

/** `git log --format=LOG_FORMAT`, split on the record/field separators it embeds. */
function parseCommits(raw: string): UpdateCommit[] {
  return raw
    .split('\x01')
    .map((record) => record.replace(/^\n/, ''))
    .filter((record) => record.trim().length > 0)
    .map((record) => {
      const [sha = '', author = '', date = '', subject = '', body = ''] = record.split('\x00');
      return {
        sha,
        shortSha: sha.slice(0, 7),
        subject: subject.trim(),
        body: body.trim(),
        author: author.trim(),
        date: date.trim(),
      };
    });
}

export async function checkForUpdate(opts: UpdateCheckOptions): Promise<UpdateCheck> {
  const remoteName = opts.remoteName ?? 'origin';
  const { repoPath, branch } = opts;

  if (!(await isGitRepo(repoPath))) {
    return emptyCheck(opts, ['unavailable']);
  }

  const git = gitClient(repoPath);
  const remotes = await git.getRemotes(true);
  const url = remotes.find((r) => r.name === remoteName)?.refs?.fetch;
  if (!url) {
    return emptyCheck(opts, ['no-remote']);
  }

  const currentSha = (await git.revparse(['HEAD'])).trim();
  const dirty = !(await isClean(repoPath));
  const trackingRef = `refs/remotes/${remoteName}/${branch}`;

  // Through remoteClient so the credentialed URL is built in memory there and
  // the call is wall-clock bounded and non-interactive, exactly as syncMirror
  // does — credential handling must live in exactly one place.
  const target: RemoteTarget = { url, remoteName, branch, tokenEnvVar: applicableToken(url, opts.tokenEnvVar) };
  let fetchError: string | undefined;
  try {
    await runRemoteGit(repoPath, target, (resolved) => [
      'fetch',
      resolved,
      `+refs/heads/${branch}:${trackingRef}`,
    ]);
  } catch (err) {
    // An unreachable remote is not a blocker on its own: it just means we can't
    // learn anything new right now, and whatever tracking ref we already have
    // is still the best answer available.
    fetchError = scrubSecrets(err instanceof Error ? err.message : String(err), opts.tokenEnvVar);
  }

  let targetSha: string | undefined;
  try {
    targetSha = (await git.revparse([trackingRef])).trim();
  } catch {
    targetSha = undefined;
  }

  const blockers: UpdateBlocker[] = [];
  if (dirty) blockers.push('dirty');

  if (!targetSha || targetSha === currentSha) {
    return emptyCheck(opts, blockers, {
      currentSha,
      targetSha,
      dirty,
      ...(fetchError ? { fetchError } : {}),
    });
  }

  const counts = await git.raw(['rev-list', '--left-right', '--count', `HEAD...${trackingRef}`]);
  const [aheadStr, behindStr] = counts.trim().split(/\s+/);
  const ahead = Number(aheadStr) || 0;
  const behind = Number(behindStr) || 0;
  const diverged = ahead > 0 && behind > 0;
  if (diverged) blockers.push('diverged');

  const commits = behind > 0 ? parseCommits(await git.raw(['log', '--reverse', `--format=${LOG_FORMAT}`, `HEAD..${trackingRef}`])) : [];
  const files =
    behind > 0
      ? (await git.raw(['diff', '--name-only', `HEAD...${trackingRef}`]))
          .split('\n')
          .map((f) => f.trim())
          .filter(Boolean)
      : [];

  return {
    available: behind > 0,
    behind,
    ahead,
    currentSha,
    targetSha,
    commits,
    files,
    depsChanged: files.some((f) => DEPENDENCY_FILE_RE.test(f)),
    dirty,
    diverged,
    blockers,
    branch,
    remoteName,
    checkedAt: new Date().toISOString(),
    ...(fetchError ? { fetchError } : {}),
  };
}
