import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import simpleGit from 'simple-git';
import { loadState } from '../src/orchestrator/pipelineStore.js';
import * as paths from '../src/projects/paths.js';
import { createProject, projectExists } from '../src/projects/projectStore.js';

const run = promisify(execFile);

/**
 * Seeds a *dev copy of this very repo* as a project inside the pipeline, so the
 * app can be used to build itself from here on.
 *
 * The copy is a snapshot of the working tree with its own fresh git history —
 * deliberately NOT a clone sharing this repo's history, because an
 * IMPLEMENTATION_REVIEW rejection does `git reset --hard` on `code/`, and that
 * must never be able to touch the real repo's commits.
 *
 *   npm run seed:self
 *
 * Idempotent: run it again to bring an existing copy up to date with the current
 * working tree, keeping the copy's own git history, its node_modules, its
 * ideation inbox and any promoted agent team. To re-cut from scratch instead,
 * delete the project directory first.
 */

const PROJECT_NAME = 'Claude Project Pipeline (dev)';
const PROJECT_ID = 'claude-project-pipeline-dev';

const DESCRIPTION =
  'A dev copy of the pipeline manager itself: a headless Node/TypeScript server (Fastify + the Claude ' +
  'Agent SDK) that drives software projects through a continuous Ideation -> Planning -> Agent Design -> ' +
  'Implementation -> Bug Fix loop with a human review gate after each Claude-producing stage, plus a ' +
  'React/Vite web GUI for review and monitoring. It is an npm-workspaces monorepo (`backend`, `frontend`). ' +
  'Read CLAUDE.md at the repo root first — it documents the architecture, the commands, and the known ' +
  'traps, and it is authoritative for how this codebase works.';

const TECH_STACK =
  'TypeScript, Node.js, Fastify, Zod, vitest, simple-git, @anthropic-ai/claude-agent-sdk; ' +
  'React 19 + Vite + TanStack Query on the frontend. npm workspaces monorepo.';

/**
 * Everything that must not travel into the copy. `backend/data` is the big one:
 * it holds every project's working tree (including, once this runs, this copy
 * itself), so including it would nest the pipeline's data inside its own code.
 */
const EXCLUDES = [
  '.git',
  'node_modules',
  'dist',
  'build',
  'backend/data',
  'backend/test/.tmp-data',
  '.env',
  '*.log',
  '.DS_Store',
  // Pipeline-managed state that lives in the copy but has no counterpart here:
  // the promoted agent team. rsync --delete would wipe it on every sync
  // otherwise, silently destroying the team an approved Agent Design produced.
  // (rsync protects excluded paths on the receiving side from deletion.)
  '.claude',
];

/**
 * Ports for the copy, so that if an agent ever runs the dev servers inside it
 * they don't fight the real instance on 4100/5173 for a socket.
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

async function main(): Promise<void> {
  const repoRoot = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
  const existing = await projectExists(PROJECT_ID);

  if (existing) {
    await assertSafeToSync();
    console.log(`Project "${PROJECT_ID}" exists — syncing it to the current working tree.`);
  } else {
    await createProject({ name: PROJECT_NAME, description: DESCRIPTION, techStack: TECH_STACK });
    console.log(`Created project "${PROJECT_ID}"`);
  }

  const codeDir = paths.codeDir(PROJECT_ID);
  const args = [
    '-a',
    '--delete',
    ...EXCLUDES.flatMap((e) => ['--exclude', e]),
    `${repoRoot}/`,
    `${codeDir}/`,
  ];
  await run('rsync', args);
  console.log(`Copied the working tree into ${codeDir}`);

  // Written once, then left alone — the operator may have tuned it.
  const envPath = path.join(codeDir, 'backend', '.env');
  if (!(await fs.access(envPath).then(() => true).catch(() => false))) {
    await fs.writeFile(envPath, COPY_ENV, 'utf8');
  }

  // createProject already ran `git init` here with a repo-local identity.
  const git = simpleGit(codeDir);
  await git.add('-A');
  const staged = await git.diff(['--cached', '--name-only']);
  if (!staged.trim()) {
    console.log('\nAlready up to date — nothing to commit.');
    return;
  }

  const changed = staged.split('\n').filter(Boolean);
  await git.commit(
    existing ? 'chore: sync dev copy with upstream working tree' : 'chore: seed dev copy of the pipeline manager',
  );
  const sha = (await git.revparse(['HEAD'])).trim();
  console.log(`Committed ${changed.length} changed file(s) as ${sha.slice(0, 8)}`);
  for (const f of changed.slice(0, 15)) console.log(`    ${f}`);
  if (changed.length > 15) console.log(`    … and ${changed.length - 15} more`);

  const fileCount = (await git.raw(['ls-files'])).split('\n').filter(Boolean).length;
  console.log(`\nDone. ${fileCount} files tracked. Project id: ${PROJECT_ID}`);
  if (!existing) console.log('Next: open the GUI, hit "+ Feature", and pick this project.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
