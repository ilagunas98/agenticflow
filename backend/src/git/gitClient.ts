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

export async function hardResetTo(cwd: string, sha: string): Promise<void> {
  await gitClient(cwd).reset(['--hard', sha]);
}

export async function isClean(cwd: string): Promise<boolean> {
  const status = await gitClient(cwd).status();
  return status.isClean();
}
