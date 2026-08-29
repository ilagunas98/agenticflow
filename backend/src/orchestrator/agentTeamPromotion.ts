import fs from 'node:fs/promises';
import path from 'node:path';
import type { SimpleGit } from 'simple-git';
import { ensureCommitIdentity, gitClient, isClean } from '../git/gitClient.js';
import * as paths from '../projects/paths.js';
import { logger } from '../utils/logger.js';

export class PromotionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PromotionError';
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

function loopNumber(loopId: string): number {
  return Number.parseInt(loopId.replace('loop-', ''), 10);
}

async function mdFileNames(dir: string): Promise<Set<string>> {
  if (!(await pathExists(dir))) return new Set();
  const entries = await fs.readdir(dir, { withFileTypes: true });
  return new Set(entries.filter((e) => e.isFile() && e.name.endsWith('.md')).map((e) => e.name));
}

export interface PromotionResult {
  committed: boolean;
  sha?: string;
  filesWritten: string[];
  filesRemoved: string[];
}

/**
 * Promotes a loop's staged, human-approved subagent team
 * (loops/<loopId>/agent-team/*.md) into the live discovery path
 * (code/.claude/agents/*.md), diffing against whatever's currently there, and
 * commits the result. Never writes onto a dirty working tree — if code/ has
 * unrelated uncommitted changes (e.g. left over from an interrupted prior
 * run), this throws PromotionError and the AGENT_DESIGN_REVIEW -> IMPLEMENTATION
 * transition is blocked rather than silently entering Implementation with a
 * half-updated team.
 */
export async function promoteAgentTeam(projectId: string, loopId: string): Promise<PromotionResult> {
  const stagedDir = paths.agentTeamDir(projectId, loopId);
  const liveDir = paths.liveAgentsDir(projectId);
  const codeDir = paths.codeDir(projectId);

  if (!(await isClean(codeDir))) {
    throw new PromotionError(
      `code/ has uncommitted changes; refusing to promote the agent team for ${loopId} onto a dirty working ` +
        'tree. Resolve or commit them first (this usually means a prior run was interrupted).',
    );
  }

  const stagedNames = await mdFileNames(stagedDir);
  if (stagedNames.size === 0) {
    throw new PromotionError(
      `No staged subagent files found at ${stagedDir} for ${loopId}; Agent Design may not have completed successfully.`,
    );
  }
  const liveNames = await mdFileNames(liveDir);
  const git = gitClient(codeDir);
  const relativeLiveDir = path.relative(codeDir, liveDir);

  try {
    await fs.mkdir(liveDir, { recursive: true });

    const filesWritten: string[] = [];
    for (const name of stagedNames) {
      const content = await fs.readFile(path.join(stagedDir, name), 'utf8');
      await fs.writeFile(path.join(liveDir, name), content, 'utf8');
      filesWritten.push(name);
    }

    const filesRemoved: string[] = [];
    for (const name of liveNames) {
      if (!stagedNames.has(name)) {
        await fs.rm(path.join(liveDir, name));
        filesRemoved.push(name);
      }
    }

    await git.add([relativeLiveDir]);

    const stagedDiff = await git.diff(['--cached', '--name-only']);
    if (!stagedDiff.trim()) {
      logger.info({ projectId, loopId }, 'agent team promotion: no changes to commit');
      return { committed: false, filesWritten, filesRemoved };
    }

    // This commit runs synchronously inside applyReview: without an identity it
    // throws, and the review-gate transition fails with it.
    await ensureCommitIdentity(codeDir);
    const commitResult = await git.commit(`chore: update agent team for loop ${loopNumber(loopId)}`);
    if (!commitResult.commit) {
      // simple-git resolves rather than rejects when the commit produced no
      // object — a pre-commit hook refusing it, most plainly. Reporting
      // committed:true with an empty sha would advance the review gate on a
      // commit that never happened, so treat it as the failure it is and let
      // the catch below put code/ back.
      throw new PromotionError(
        `Committing the agent team for ${loopId} produced no commit; a pre-commit hook or git configuration ` +
          'in code/ is likely refusing it.',
      );
    }
    logger.info(
      { projectId, loopId, sha: commitResult.commit, filesWritten, filesRemoved },
      'agent team promoted',
    );
    return { committed: true, sha: commitResult.commit, filesWritten, filesRemoved };
  } catch (err) {
    // Undo this function's own writes before giving up. Without this, a failed
    // commit leaves the new team written and staged, so the clean-tree guard at
    // the top of this very function rejects every retry — the operator sees a
    // "dirty working tree" error that has nothing to do with what actually went
    // wrong, and has to fix it by hand. Scoped to the agents directory, so any
    // unrelated work in code/ is untouched.
    await rollbackAgentsDir(git, relativeLiveDir).catch((cleanupErr) => {
      logger.warn(
        { projectId, loopId, err: cleanupErr },
        'agent team promotion: could not roll back the staged team; code/ may need manual cleanup',
      );
    });
    throw err;
  }
}

/**
 * Restores `.claude/agents/` to its committed state: unstage, restore tracked
 * files, then drop whatever is left untracked.
 *
 * Every step is individually tolerated — the directory may not exist in HEAD at
 * all on a first promotion — because this runs on an error path and must never
 * replace the original failure with one of its own.
 */
async function rollbackAgentsDir(git: SimpleGit, relativeLiveDir: string): Promise<void> {
  const hasHead = await git
    .raw(['rev-parse', '--verify', 'HEAD'])
    .then(() => true)
    .catch(() => false);

  if (hasHead) {
    await git.raw(['reset', '--', relativeLiveDir]).catch(() => undefined);
    await git.raw(['checkout', 'HEAD', '--', relativeLiveDir]).catch(() => undefined);
  } else {
    // A repo with no commits has no HEAD to reset or restore against, and both
    // of those fail there — leaving the files staged, which is exactly the
    // dirty state this is meant to clear. Unstaging is all that is possible,
    // and all that is needed: `clean` below removes what is left.
    await git.raw(['rm', '-r', '--cached', '--ignore-unmatch', '--', relativeLiveDir]).catch(() => undefined);
  }

  await git.raw(['clean', '-fd', '--', relativeLiveDir]).catch(() => undefined);
}
