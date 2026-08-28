import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gitClient } from '../git/gitClient.js';
import { scrubSecrets } from '../git/remoteClient.js';
import { logger } from '../utils/logger.js';
import { checkForUpdate, type UpdateBlocker, type UpdateCheck } from './updateChecker.js';

/**
 * The safety gate: take the checkout the server runs from onto the commit the
 * user approved, or leave it byte-for-byte as it was.
 *
 * The whole design follows from one fact: the server runs under `tsx watch` out
 * of this very checkout, so the moment the branch pointer moves the process
 * hot-reloads. Two consequences shape everything below.
 *
 *  1. **Everything that can fail happens before the fast-forward.** The
 *     incoming commit is checked out into a throwaway worktree and verified
 *     there; dependencies are installed before the merge, not after. By the
 *     time the branch pointer moves, the only remaining step is a best-effort
 *     status write. A failed update therefore cannot leave a broken server —
 *     it never became the server at all.
 *  2. **The final status write may never land.** The restart can cut it off
 *     mid-flight, so `readUpdateStatus` reconciles against git rather than
 *     trusting the record — the same "derive the snapshot, trust the history"
 *     discipline `orchestrator/pipelineStore.ts` uses.
 *
 * Like `syncMirror`, the merge is **fast-forward only**: never a merge commit,
 * never a rebase, never a force. Divergence is a blocker, not something to
 * resolve automatically.
 */

export type ApplyFailureKind =
  | 'blocked' // a precondition said no (dirty, diverged, stage running, ...)
  | 'target-moved' // the remote is no longer at the commit the user approved
  | 'nothing-to-do' // already up to date
  | 'verification-failed' // the incoming code didn't build/typecheck
  | 'install-failed' // dependency install failed; manifests restored
  | 'merge-failed'; // the fast-forward itself was refused

export interface VerificationRun {
  command: string;
  ok: boolean;
  /** Tail of the command's combined stdout/stderr — enough to diagnose, bounded. */
  output: string;
  durationMs: number;
}

export type UpdatePhase = 'verifying' | 'installing' | 'applying' | 'applied' | 'failed';

export interface UpdateStatusRecord {
  phase: UpdatePhase;
  fromSha: string;
  toSha: string;
  startedAt: string;
  finishedAt?: string;
  verification: VerificationRun[];
  error?: string;
  kind?: ApplyFailureKind;
  blockers?: UpdateBlocker[];
  depsInstalled?: boolean;
}

export interface ApplyUpdateResult {
  ok: boolean;
  phase: UpdatePhase;
  fromSha: string;
  toSha: string;
  verification: VerificationRun[];
  error?: string;
  kind?: ApplyFailureKind;
  blockers?: UpdateBlocker[];
  depsInstalled?: boolean;
}

export interface ApplyUpdateOptions {
  repoPath: string;
  branch: string;
  remoteName?: string;
  tokenEnvVar?: string;
  /** The commit the user actually approved patch notes for. A mismatch aborts. */
  expectedTargetSha: string;
  /** Shell commands that must all succeed in the verification worktree. Empty means no verification. */
  verifyCommands: string[];
  verifyTimeoutMs?: number;
  statusPath: string;
  /** Blockers the caller knows about that the git layer can't see — e.g. a Claude stage mid-run. */
  extraBlockers?: UpdateBlocker[];
  /** Off in tests, so the suite never shells out to npm. */
  installDeps?: boolean;
}

const DEFAULT_VERIFY_TIMEOUT_MS = 600_000;
// Enough of a `tsc` or `vite build` failure to diagnose it, without pushing a
// whole build log through an HTTP response and into React state.
const MAX_OUTPUT_CHARS = 8_000;

const MANIFEST_FILES = ['package.json', 'package-lock.json', 'npm-shrinkwrap.json'];

function tail(text: string): string {
  const trimmed = text.trimEnd();
  if (trimmed.length <= MAX_OUTPUT_CHARS) return trimmed;
  return `[... truncated to the last ${MAX_OUTPUT_CHARS} characters ...]\n${trimmed.slice(-MAX_OUTPUT_CHARS)}`;
}

// --- Status persistence -----------------------------------------------------

export async function writeUpdateStatus(statusPath: string, record: UpdateStatusRecord): Promise<void> {
  await fs.mkdir(path.dirname(statusPath), { recursive: true });
  await fs.writeFile(statusPath, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
}

/**
 * The persisted record, reconciled against the repo's actual HEAD. A record
 * still saying `applying` whose `toSha` is now checked out means the merge
 * succeeded and the restart ate the final write — report the truth, not the
 * last thing we managed to save.
 */
export async function readUpdateStatus(statusPath: string, repoPath: string): Promise<UpdateStatusRecord | undefined> {
  let record: UpdateStatusRecord;
  try {
    record = JSON.parse(await fs.readFile(statusPath, 'utf8')) as UpdateStatusRecord;
  } catch {
    return undefined;
  }

  if (record.phase !== 'applying') return record;

  try {
    const head = (await gitClient(repoPath).revparse(['HEAD'])).trim();
    if (head === record.toSha) {
      return { ...record, phase: 'applied', finishedAt: record.finishedAt ?? new Date().toISOString() };
    }
  } catch {
    // Can't read the repo — leave the record as it stands rather than guessing.
  }
  return record;
}

// --- Verification -----------------------------------------------------------

/** One shell command in `cwd`, with a hard wall-clock bound and its output captured. */
function runCommand(command: string, cwd: string, timeoutMs: number): Promise<VerificationRun> {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const child = spawn(command, {
      cwd,
      shell: true,
      // A verification command must never be able to block on a prompt or a
      // pager: nothing is attached to its stdin and there is no terminal.
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, CI: '1', GIT_TERMINAL_PROMPT: '0', NO_COLOR: '1' },
    });

    let output = '';
    const capture = (chunk: Buffer) => {
      output += chunk.toString();
      // Bound memory as well as the reported tail: a runaway build can print
      // hundreds of megabytes, and we only ever show the end of it.
      if (output.length > MAX_OUTPUT_CHARS * 4) output = output.slice(-MAX_OUTPUT_CHARS * 2);
    };
    child.stdout.on('data', capture);
    child.stderr.on('data', capture);

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    const finish = (ok: boolean, extra = '') => {
      clearTimeout(timer);
      resolve({ command, ok, output: tail(output + extra), durationMs: Date.now() - startedAt });
    };

    child.on('error', (err) => finish(false, `\n${err.message}`));
    child.on('close', (code) => {
      if (timedOut) return finish(false, `\nVerification command exceeded ${timeoutMs}ms and was killed.`);
      finish(code === 0);
    });
  });
}

/**
 * Symlink the live checkout's installed dependencies into the worktree. npm
 * workspaces hoist most packages to the root, but `frontend/node_modules` keeps
 * its own `vite`/`typescript` (they conflict with the backend's), so every
 * level that exists has to be linked or the verification can't resolve its own
 * tools. Missing directories are skipped, not an error.
 */
async function linkNodeModules(repoPath: string, worktree: string): Promise<void> {
  for (const rel of ['node_modules', 'backend/node_modules', 'frontend/node_modules']) {
    const source = path.join(repoPath, rel);
    try {
      await fs.stat(source);
    } catch {
      continue;
    }
    const dest = path.join(worktree, rel);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.rm(dest, { recursive: true, force: true });
    await fs.symlink(source, dest, 'dir');
  }
}

async function removeWorktree(repoPath: string, worktree: string): Promise<void> {
  const git = gitClient(repoPath);
  try {
    await git.raw(['worktree', 'remove', '--force', worktree]);
  } catch {
    // Fall through to prune: a partially-created worktree may not be removable
    // by path, but must still not be left registered in .git/worktrees.
    await fs.rm(worktree, { recursive: true, force: true }).catch(() => {});
  }
  await git.raw(['worktree', 'prune']).catch(() => {});
}

// --- The gate ---------------------------------------------------------------

function fail(
  record: UpdateStatusRecord,
  kind: ApplyFailureKind,
  error: string,
  extra: Partial<UpdateStatusRecord> = {},
): UpdateStatusRecord {
  return {
    ...record,
    ...extra,
    phase: 'failed',
    kind,
    error,
    finishedAt: new Date().toISOString(),
  };
}

function toResult(record: UpdateStatusRecord): ApplyUpdateResult {
  return {
    ok: record.phase === 'applied',
    phase: record.phase,
    fromSha: record.fromSha,
    toSha: record.toSha,
    verification: record.verification,
    ...(record.error ? { error: record.error } : {}),
    ...(record.kind ? { kind: record.kind } : {}),
    ...(record.blockers ? { blockers: record.blockers } : {}),
    ...(record.depsInstalled !== undefined ? { depsInstalled: record.depsInstalled } : {}),
  };
}

export async function applyUpdate(opts: ApplyUpdateOptions): Promise<ApplyUpdateResult> {
  const { repoPath, branch, expectedTargetSha, statusPath } = opts;
  const remoteName = opts.remoteName ?? 'origin';
  const verifyTimeoutMs = opts.verifyTimeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;
  const installDeps = opts.installDeps ?? true;

  // Re-check rather than trusting anything the caller cached: between the user
  // reading the patch notes and clicking the button, the tree can go dirty, a
  // stage can start, or the remote can move on.
  const check: UpdateCheck = await checkForUpdate({
    repoPath,
    branch,
    remoteName,
    tokenEnvVar: opts.tokenEnvVar,
  });

  let record: UpdateStatusRecord = {
    phase: 'verifying',
    fromSha: check.currentSha,
    toSha: expectedTargetSha,
    startedAt: new Date().toISOString(),
    verification: [],
  };

  const blockers = [...check.blockers, ...(opts.extraBlockers ?? [])];
  if (blockers.length > 0) {
    record = fail(record, 'blocked', `Update blocked: ${blockers.join(', ')}.`, { blockers });
    await writeUpdateStatus(statusPath, record);
    return toResult(record);
  }

  if (!check.available || !check.targetSha) {
    record = fail(record, 'nothing-to-do', 'There is no update to apply.');
    await writeUpdateStatus(statusPath, record);
    return toResult(record);
  }

  // The user approved *these* patch notes. Anything else needs a fresh look.
  if (check.targetSha !== expectedTargetSha) {
    record = fail(
      record,
      'target-moved',
      `The update source moved to ${check.targetSha.slice(0, 7)} since these release notes were shown (${expectedTargetSha.slice(0, 7)}). Review the new changes and try again.`,
    );
    await writeUpdateStatus(statusPath, record);
    return toResult(record);
  }

  await writeUpdateStatus(statusPath, record);

  const git = gitClient(repoPath);
  const trackingRef = `refs/remotes/${remoteName}/${branch}`;
  const worktree = path.join(os.tmpdir(), `agenticflow-update-${expectedTargetSha.slice(0, 12)}`);

  // --- Verify the incoming commit somewhere that isn't the running server ---
  let depsInstalled = false;
  try {
    await fs.rm(worktree, { recursive: true, force: true });
    await git.raw(['worktree', 'prune']);
    await git.raw(['worktree', 'add', '--detach', worktree, expectedTargetSha]);

    if (check.depsChanged && installDeps) {
      // Symlinking the live node_modules here would verify against the *old*
      // dependency tree and report a pass that means nothing.
      const install = await runCommand('npm install --no-audit --no-fund', worktree, verifyTimeoutMs);
      record.verification.push(install);
      if (!install.ok) {
        record = fail(record, 'install-failed', 'Installing the update\'s dependencies failed; nothing was changed.');
        await removeWorktree(repoPath, worktree);
        await writeUpdateStatus(statusPath, record);
        return toResult(record);
      }
    } else {
      await linkNodeModules(repoPath, worktree);
    }

    for (const command of opts.verifyCommands) {
      const run = await runCommand(command, worktree, verifyTimeoutMs);
      record.verification.push(run);
      if (!run.ok) {
        record = fail(
          record,
          'verification-failed',
          `The incoming code failed verification (\`${command}\`), so it was not applied. The server is still running the previous version.`,
        );
        await removeWorktree(repoPath, worktree);
        await writeUpdateStatus(statusPath, record);
        return toResult(record);
      }
    }

    // --- Install the target's dependencies into the LIVE checkout ---
    // Before the merge, deliberately: installing afterwards races the `tsx
    // watch` restart into code whose new dependency isn't on disk yet.
    if (check.depsChanged && installDeps) {
      record = { ...record, phase: 'installing' };
      await writeUpdateStatus(statusPath, record);
      const copied: string[] = [];
      try {
        for (const rel of manifestPaths(check.files)) {
          const from = path.join(worktree, rel);
          try {
            await fs.copyFile(from, path.join(repoPath, rel));
            copied.push(rel);
          } catch {
            // The manifest was deleted upstream; the install below sorts it out.
          }
        }
        const install = await runCommand('npm install --no-audit --no-fund', repoPath, verifyTimeoutMs);
        record.verification.push(install);
        if (!install.ok) throw new Error('npm install failed in the live checkout');
        depsInstalled = true;
      } catch (err) {
        // Put the checkout back exactly as it was — the copied manifests are the
        // only thing we have touched at this point.
        if (copied.length > 0) await git.raw(['checkout', '--', ...copied]).catch(() => {});
        record = fail(
          record,
          'install-failed',
          `Installing the update's dependencies failed, so it was not applied: ${scrubSecrets(
            err instanceof Error ? err.message : String(err),
            opts.tokenEnvVar,
          )}`,
        );
        await removeWorktree(repoPath, worktree);
        await writeUpdateStatus(statusPath, record);
        return toResult(record);
      }
    }
  } catch (err) {
    record = fail(
      record,
      'verification-failed',
      scrubSecrets(err instanceof Error ? err.message : String(err), opts.tokenEnvVar),
    );
    await removeWorktree(repoPath, worktree);
    await writeUpdateStatus(statusPath, record);
    return toResult(record);
  }

  // Cleanup happens BEFORE the merge: afterwards the restart may cut us off
  // mid-call and leave a registered worktree behind forever.
  await removeWorktree(repoPath, worktree);

  // --- The point of no return -------------------------------------------------
  record = { ...record, phase: 'applying', depsInstalled };
  await writeUpdateStatus(statusPath, record);

  try {
    await git.raw(['merge', '--ff-only', trackingRef]);
  } catch (err) {
    record = fail(
      record,
      'merge-failed',
      scrubSecrets(err instanceof Error ? err.message : String(err), opts.tokenEnvVar),
      { depsInstalled },
    );
    await writeUpdateStatus(statusPath, record);
    return toResult(record);
  }

  record = { ...record, phase: 'applied', finishedAt: new Date().toISOString() };
  logger.info({ repoPath, fromSha: record.fromSha, toSha: record.toSha }, 'app update applied');
  // Best effort from here: `tsx watch` has already seen the working tree change
  // and may kill this process before either of the next two lines completes.
  // `readUpdateStatus` reconciles against HEAD precisely so that is harmless.
  await writeUpdateStatus(statusPath, record).catch(() => {});
  return toResult(record);
}

/** The manifests actually touched by this update, relative to the repo root. */
function manifestPaths(files: string[]): string[] {
  return files.filter((f) => MANIFEST_FILES.includes(path.basename(f)));
}
