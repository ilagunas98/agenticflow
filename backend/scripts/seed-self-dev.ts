import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import simpleGit from 'simple-git';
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
 *   npm run seed:self --workspace backend
 *
 * Re-running is a no-op if the project already exists; delete its directory
 * first to re-cut a clean copy.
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
];

/**
 * Ports for the copy, so that if an agent ever runs the dev servers inside it
 * they don't fight the real instance on 4100/5173 for a socket.
 */
const COPY_ENV = ['PORT=4200', 'DATA_DIR=./data', 'AUTO_ADVANCE=false', ''].join('\n');

async function main(): Promise<void> {
  const repoRoot = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));

  if (await projectExists(PROJECT_ID)) {
    console.log(`Project "${PROJECT_ID}" already exists — leaving it alone.`);
    console.log(`To re-cut a clean copy: rm -rf ${paths.projectDir(PROJECT_ID)} && re-run this script.`);
    return;
  }

  await createProject({ name: PROJECT_NAME, description: DESCRIPTION, techStack: TECH_STACK });
  console.log(`Created project "${PROJECT_ID}"`);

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

  await fs.writeFile(path.join(codeDir, 'backend', '.env'), COPY_ENV, 'utf8');

  // createProject already ran `git init` here with a repo-local identity.
  const git = simpleGit(codeDir);
  await git.add('-A');
  await git.commit('chore: seed dev copy of the pipeline manager');
  const sha = (await git.revparse(['HEAD'])).trim();
  console.log(`Committed the snapshot as ${sha.slice(0, 8)} on a fresh history`);

  const fileCount = (await git.raw(['ls-files'])).split('\n').filter(Boolean).length;
  console.log(`\nDone. ${fileCount} files tracked. Project id: ${PROJECT_ID}`);
  console.log('Next: open the GUI, hit "+ Feature", and pick this project.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
