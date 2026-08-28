import { buildCommitMessage } from '../claude/commitMessageGenerator.js';
import { config } from '../config.js';
import { loadState } from '../orchestrator/pipelineStore.js';
import * as paths from '../projects/paths.js';
import { logger } from '../utils/logger.js';
import { commitAll, workingTreeFiles } from './gitClient.js';
import { findBlockedPaths } from './secretGuard.js';

/**
 * Why a commit didn't happen. Every one of these is a normal outcome that
 * still lets the push proceed with whatever history is already committed —
 * only `BlockedPathsError` stops a push.
 */
export type CommitSkipReason =
  | 'disabled' // AUTO_COMMIT_ENABLED=false
  | 'clean' // nothing uncommitted
  | 'stage-running'; // a Claude stage is mid-write

export interface WorkingTreeCommitResult {
  committed: boolean;
  sha?: string;
  message?: string;
  fileCount?: number;
  skipped?: CommitSkipReason;
}

/**
 * Thrown when the dirty tree contains a path the secret guard refuses to
 * stage. Fails the whole push rather than committing everything *except* the
 * blocked file: a partial commit would quietly publish the rest, which is the
 * surprise this guard exists to prevent.
 */
export class BlockedPathsError extends Error {
  readonly blocked: string[];
  constructor(blocked: string[]) {
    super(
      `Refusing to commit: ${blocked.length} path(s) look like credentials — ${blocked.join(', ')}. ` +
        'Add them to .gitignore (or remove them) and push again.',
    );
    this.name = 'BlockedPathsError';
    this.blocked = blocked;
  }
}

/**
 * Commits a project's dirty `code/` working tree ahead of a push, so that
 * "Push now" publishes the work a user can see rather than only the commits
 * the pipeline happened to make. Shared verbatim by the manual push route and
 * the auto-push that fires at loop close.
 *
 * Deliberately NOT part of `pushToRemote`: git/remoteClient.ts is the
 * credential-safe transport layer and stays a pure git-transport module, with
 * no knowledge of pipeline state or Claude.
 */
export async function commitWorkingTree(projectId: string): Promise<WorkingTreeCommitResult> {
  if (!config.autoCommitEnabled) return { committed: false, skipped: 'disabled' };

  const cwd = paths.codeDir(projectId);
  const files = await workingTreeFiles(cwd);
  if (files.length === 0) return { committed: false, skipped: 'clean' };

  // A stage running under bypassPermissions may be halfway through writing a
  // file. Committing that is worse than committing nothing, so leave the tree
  // alone and let the push publish existing history.
  const state = await loadState(projectId);
  if (state?.currentStatus === 'running') {
    logger.info({ projectId, stage: state.currentStage }, 'skipping auto-commit: a stage is still running');
    return { committed: false, skipped: 'stage-running' };
  }

  const blocked = findBlockedPaths(files);
  if (blocked.length > 0) {
    logger.warn({ projectId, blocked }, 'auto-commit blocked: credential-shaped paths in the working tree');
    throw new BlockedPathsError(blocked);
  }

  const message = await buildCommitMessage(projectId, cwd, files);
  const sha = await commitAll(cwd, message);
  logger.info({ projectId, sha, files: files.length }, 'auto-committed working tree ahead of push');
  return { committed: true, sha, message, fileCount: files.length };
}
