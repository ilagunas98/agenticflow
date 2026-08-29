import simpleGit, { type SimpleGit } from 'simple-git';

export function gitClient(cwd: string): SimpleGit {
  return simpleGit(cwd);
}

export async function currentSha(cwd: string): Promise<string> {
  const sha = await gitClient(cwd).revparse(['HEAD']);
  return sha.trim();
}

/** Diff of the working tree against `sinceSha`, optionally excluding pathspecs (e.g. `.claude/agents`). */
export async function diffSince(
  cwd: string,
  sinceSha: string,
  excludePathspecs: string[] = [],
): Promise<string> {
  return gitClient(cwd).diff([sinceSha, '--', '.', ...excludePathspecs.map((p) => `:!${p}`)]);
}

export interface CommitSummary {
  sha: string;
  message: string;
  date: string;
  author: string;
}

/**
 * Commits reachable from HEAD but not from `sinceSha`. Passing `undefined`
 * (nothing scanned yet) falls back to the most recent `maxCount` commits.
 */
export async function logSince(
  cwd: string,
  sinceSha: string | undefined,
  maxCount = 50,
): Promise<CommitSummary[]> {
  const log = sinceSha
    ? await gitClient(cwd).log({ from: sinceSha, to: 'HEAD', maxCount })
    : await gitClient(cwd).log({ maxCount });
  return log.all.map((c) => ({
    sha: c.hash,
    message: c.message,
    date: c.date,
    author: c.author_name,
  }));
}

/** `git diff --stat` between two commits — a cheap, token-light shape-of-the-change summary. */
export async function diffStat(cwd: string, sinceSha: string, toSha = 'HEAD'): Promise<string> {
  return gitClient(cwd).diff([`${sinceSha}..${toSha}`, '--stat']);
}

/**
 * The `--stat` counterpart of `diffSince`: working tree vs `sinceSha`, honouring
 * the same exclusions. `diffStat` can't express this — it takes two commits, and
 * a stage's output lives in the working tree until something commits it.
 */
export async function diffStatSince(
  cwd: string,
  sinceSha: string,
  excludePathspecs: string[] = [],
): Promise<string> {
  return gitClient(cwd).diff([sinceSha, '--stat', '--', '.', ...excludePathspecs.map((p) => `:!${p}`)]);
}

/** True once the repo has at least one commit — `revparse HEAD` throws on an empty repo. */
export async function hasCommits(cwd: string): Promise<boolean> {
  try {
    await currentSha(cwd);
    return true;
  } catch {
    return false;
  }
}

export async function hardResetTo(cwd: string, sha: string): Promise<void> {
  await gitClient(cwd).reset(['--hard', sha]);
}

/**
 * `isClean` for background readers, using git's `--no-optional-locks`.
 *
 * A plain `git status` refreshes and may *write* `.git/index`, which takes
 * `index.lock` — so a speculative background check can collide with a foreground
 * write on the same repo (`hardResetTo` during an IMPLEMENTATION_REVIEW
 * rejection, say) and fail it with "Unable to create index.lock". This flag
 * exists for exactly that case: skip anything requiring a lock, at the cost of
 * a possibly-staler stat cache, which a speculative caller does not care about.
 */
export async function isCleanReadOnly(cwd: string): Promise<boolean> {
  const raw = await gitClient(cwd).raw(['--no-optional-locks', 'status', '--porcelain']);
  return raw.trim().length === 0;
}

export async function isClean(cwd: string): Promise<boolean> {
  const status = await gitClient(cwd).status();
  return status.isClean();
}

/**
 * Every path with uncommitted work, repo-relative — modified, deleted, and
 * untracked alike. Files excluded by `.gitignore` never appear (git doesn't
 * report them), so the project's own ignore rules are the first filter and
 * `secretGuard.ts` is the second.
 */
export async function workingTreeFiles(cwd: string): Promise<string[]> {
  const status = await gitClient(cwd).status();
  // `status.files` covers staged, unstaged, and untracked entries in one list;
  // renames arrive as "old -> new", so keep the destination path.
  const paths = status.files.map((f) => (f.path.includes(' -> ') ? (f.path.split(' -> ')[1] ?? f.path) : f.path));
  return [...new Set(paths)].sort();
}

/**
 * Every file git tracks, repo-relative and sorted — `git ls-files`.
 *
 * Not to be confused with `workingTreeFiles` above, which reports only paths
 * with *uncommitted* work. This is the whole checked-in tree, which is what a
 * structural summary of the repository needs.
 */
export async function listTrackedFiles(cwd: string): Promise<string[]> {
  const raw = await gitClient(cwd).raw(['ls-files']);
  return raw
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .sort();
}

/** Stages everything (including deletions and untracked files) and commits it. Returns the new sha. */
export async function commitAll(cwd: string, message: string): Promise<string> {
  const git = gitClient(cwd);
  await git.add(['-A']);
  await git.commit(message);
  return currentSha(cwd);
}
