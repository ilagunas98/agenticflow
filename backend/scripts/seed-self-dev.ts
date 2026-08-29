import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import simpleGit from 'simple-git';
import { ensureCommitIdentity } from '../src/git/gitClient.js';
import { loadState } from '../src/orchestrator/pipelineStore.js';
import * as paths from '../src/projects/paths.js';
import { createProject, projectExists } from '../src/projects/projectStore.js';

/**
 * Seeds a *dev copy of this very repo* as a project inside the pipeline, so the
 * app can be used to build itself from here on.
 *
 *   npm run seed:self
 *
 * The copy is a real **clone** sharing this repo's history, so the two can
 * mirror each other through their common remote (see orchestrator/mirrorSync.ts).
 * It was previously an rsync snapshot with its own fresh history, on the theory
 * that an IMPLEMENTATION_REVIEW rejection's `git reset --hard` on `code/` must
 * never reach the real repo's commits. A clone is safe from that: `code/` has
 * its own `.git`, and a reset there moves only the clone's branch pointer — it
 * cannot rewrite history in the repo it was cloned from. What unrelated
 * histories *did* guarantee was that nothing could ever sync, which is why they
 * are gone.
 *
 * Idempotent: run it again to fast-forward an existing copy onto this repo's
 * committed history, keeping its node_modules, its ideation inbox, and its
 * `backend/.env`. To re-cut from scratch, delete the project directory first.
 *
 * Fetches from this repo's own path on disk rather than over the network, so
 * seeding needs no credentials and works offline. `origin` in the copy is then
 * pointed at whatever remote this repo uses, which is what the mirror syncs
 * through.
 */

const PROJECT_NAME = 'AgenticFlow (dev)';
const PROJECT_ID = 'agenticflow-dev';

const DESCRIPTION =
  'A dev copy of AgenticFlow itself: a headless Node/TypeScript server (Fastify + the Claude ' +
  'Agent SDK) that drives software projects through a continuous Ideation -> Planning -> Agent Design -> ' +
  'Implementation -> Bug Fix loop with a human review gate after each Claude-producing stage, plus a ' +
  'React/Vite web GUI for review and monitoring. It is an npm-workspaces monorepo (`backend`, `frontend`). ' +
  'Read CLAUDE.md at the repo root first — it documents the architecture, the commands, and the known ' +
  'traps, and it is authoritative for how this codebase works.';

const TECH_STACK =
  'TypeScript, Node.js, Fastify, Zod, vitest, simple-git, @anthropic-ai/claude-agent-sdk; ' +
  'React 19 + Vite + TanStack Query on the frontend. npm workspaces monorepo.';

/**
 * Ports for the copy, so that if an agent ever runs the dev servers inside it
 * they don't fight the real instance on 4100/5173 for a socket. Untracked
 * (`.env` is gitignored), so a clone never carries it and it is written once.
 */
const COPY_ENV = ['PORT=4200', 'DATA_DIR=./data', 'AUTO_ADVANCE=false', ''].join('\n');

/**
 * Re-syncing under a loop that's mid-flight would pull the ground out from
 * under it: the Implementation stage diffs against a sha captured before it
 * ran, and a rejection hard-resets to that sha. Only sync a parked project.
 */
async function assertSafeToSync(): Promise<void> {
  const state = await loadState(PROJECT_ID);
  if (!state || state.currentStage === 'IDEATION') return;
  throw new Error(
    `${PROJECT_ID} has a loop in flight (${state.currentLoopId}, ` +
      `${state.currentStage}/${state.currentStatus}). Finish or abandon it before syncing code/, ` +
      'or the running loop will be working against a tree that changed underneath it.',
  );
}

/** This repo's own `origin`, so the copy mirrors through the same remote. */
async function upstreamRemoteUrl(repoRoot: string): Promise<string | undefined> {
  const remotes = await simpleGit(repoRoot).getRemotes(true);
  return remotes.find((r) => r.name === 'origin')?.refs?.fetch || undefined;
}

async function main(): Promise<void> {
  const repoRoot = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
  const sourceGit = simpleGit(repoRoot);
  const branch = (await sourceGit.raw(['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
  const sourceHead = (await sourceGit.revparse(['HEAD'])).trim();
  const existing = await projectExists(PROJECT_ID);
  const codeDir = paths.codeDir(PROJECT_ID);

  if (existing) {
    await assertSafeToSync();
    console.log(`Project "${PROJECT_ID}" exists — fast-forwarding it onto ${branch} (${sourceHead.slice(0, 8)}).`);

    const git = simpleGit(codeDir);
    // Fetch straight from this repo's path into the copy's tracking ref, then
    // fast-forward only. A copy that has diverged (its own commits, or a
    // rejection's hard reset) is reported rather than reset — losing work
    // silently is exactly what a "sync" script must never do.
    await git.raw(['fetch', repoRoot, `+refs/heads/${branch}:refs/remotes/upstream/${branch}`]);
    try {
      await git.raw(['merge', '--ff-only', `refs/remotes/upstream/${branch}`]);
    } catch {
      const head = (await git.revparse(['HEAD'])).trim();
      throw new Error(
        `The dev copy at ${codeDir} has diverged from this repo (copy is at ${head.slice(0, 8)}, ` +
          `this repo at ${sourceHead.slice(0, 8)}) and cannot be fast-forwarded. Reconcile it by hand, ` +
          'or delete the project directory and re-seed.',
      );
    }
  } else {
    await createProject({ name: PROJECT_NAME, description: DESCRIPTION, techStack: TECH_STACK });
    console.log(`Created project "${PROJECT_ID}"`);

    // createProject ran `git init` here; a clone needs the directory empty.
    // Removing it also discards the repo-local commit identity createProject
    // set, and a clone inherits none — so re-apply it, or every commit into the
    // dev copy fails with "Author identity unknown" on a host with no global
    // git user (agent-team promotion is the first one that usually hits it).
    await fs.rm(codeDir, { recursive: true, force: true });
    await simpleGit().clone(repoRoot, codeDir, ['--branch', branch]);
    await ensureCommitIdentity(codeDir);
    console.log(`Cloned this repo's history into ${codeDir}`);
  }

  // Point the copy at the shared remote, so mirroring goes through it rather
  // than through this checkout's path. Absent an origin here, the copy keeps
  // pointing at this repo on disk, which still syncs — just locally.
  const upstream = await upstreamRemoteUrl(repoRoot);
  const git = simpleGit(codeDir);
  if (upstream) {
    const copyRemotes = await git.getRemotes(false);
    if (copyRemotes.some((r) => r.name === 'origin')) {
      await git.remote(['set-url', 'origin', upstream]);
    } else {
      await git.addRemote('origin', upstream);
    }
    console.log(`origin -> ${upstream}`);
  }

  // Written once, then left alone — the operator may have tuned it.
  const envPath = path.join(codeDir, 'backend', '.env');
  if (!(await fs.access(envPath).then(() => true).catch(() => false))) {
    await fs.mkdir(path.dirname(envPath), { recursive: true });
    await fs.writeFile(envPath, COPY_ENV, 'utf8');
  }

  const head = (await git.revparse(['HEAD'])).trim();
  const fileCount = (await git.raw(['ls-files'])).split('\n').filter(Boolean).length;
  console.log(`\nDone. ${fileCount} files tracked, at ${head.slice(0, 8)}. Project id: ${PROJECT_ID}`);
  if (!existing) console.log('Next: open the GUI, hit "+ Feature", and pick this project.');
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
