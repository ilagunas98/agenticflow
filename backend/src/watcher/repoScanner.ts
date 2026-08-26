import fs from 'node:fs/promises';
import { type CommitSummary, currentSha, diffStat, hasCommits, logSince } from '../git/gitClient.js';
import * as paths from '../projects/paths.js';

export interface RepoScan {
  sinceSha?: string;
  headSha: string;
  commits: CommitSummary[];
  diffStat: string;
}

async function readIfExists(p: string): Promise<string | undefined> {
  try {
    return await fs.readFile(p, 'utf8');
  } catch {
    return undefined;
  }
}

export async function readLastScannedCommit(projectId: string): Promise<string | undefined> {
  const raw = await readIfExists(paths.lastScannedCommitPath(projectId));
  const sha = raw?.trim();
  return sha || undefined;
}

export async function markScanned(projectId: string, sha: string): Promise<void> {
  await fs.mkdir(paths.watcherDir(projectId), { recursive: true });
  await fs.writeFile(paths.lastScannedCommitPath(projectId), `${sha}\n`, 'utf8');
}

/**
 * Event-driven repo scan — deliberately *not* a continuous fs watcher. Called
 * right after the Implementation and Bug Fix stages complete, it reads what
 * landed in `code/` since the last scan so the suggestion generator has a
 * concrete, bounded change set to reason about.
 *
 * Returns `null` when there is nothing new (no commits at all, or HEAD is
 * already the last-scanned sha), so callers can skip the Claude call entirely.
 */
export async function scanRepo(projectId: string): Promise<RepoScan | null> {
  const codeDir = paths.codeDir(projectId);
  if (!(await hasCommits(codeDir))) return null;

  const headSha = await currentSha(codeDir);
  const sinceSha = await readLastScannedCommit(projectId);
  if (sinceSha === headSha) return null;

  const commits = await logSince(codeDir, sinceSha);
  if (commits.length === 0) return null;

  const stat = sinceSha ? await diffStat(codeDir, sinceSha, headSha) : '';
  return { sinceSha, headSha, commits, diffStat: stat };
}
