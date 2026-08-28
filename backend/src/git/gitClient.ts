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

/** Stages everything (including deletions and untracked files) and commits it. Returns the new sha. */
export async function commitAll(cwd: string, message: string): Promise<string> {
  const git = gitClient(cwd);
  await git.add(['-A']);
  await git.commit(message);
  return currentSha(cwd);
}
