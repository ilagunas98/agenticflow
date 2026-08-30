import fs from 'node:fs/promises';
import path from 'node:path';
import simpleGit from 'simple-git';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server.js';
import { readHistory } from '../src/orchestrator/pipelineStore.js';
import { loadState } from '../src/orchestrator/orchestrator.js';
import { ensureCodeLevelWithRemote, PreLoopSyncError } from '../src/orchestrator/preLoopSync.js';
import { createIdeationEntry, listIdeationEntries } from '../src/projects/ideationStore.js';
import * as paths from '../src/projects/paths.js';

/**
 * Covers orchestrator/preLoopSync.ts — the loop-start gate that reconciles a
 * project's `code/` tree with its remote before anything is mutated, so the
 * push-only ratchet can no longer surface as a `non-fast-forward` failure
 * *after* a whole loop has been paid for.
 *
 * Fully offline: every "remote" is a local bare repo under this file's own
 * temp dir. Each case gets its own project id and its own bare repo, since
 * vitest runs test files in parallel and several cases deliberately leave
 * their repos diverged.
 */
const BARES_ROOT = path.resolve(process.cwd(), 'test', '.tmp-data', 'preLoopSync-bares');

let app: FastifyInstance;
const createdProjects: string[] = [];

async function bareAt(name: string): Promise<string> {
  const dir = path.join(BARES_ROOT, name);
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(dir, { recursive: true });
  await simpleGit(dir).init(true, ['--initial-branch=main']);
  return dir;
}

async function headOf(repo: string): Promise<string> {
  return (await simpleGit(repo).revparse(['HEAD'])).trim();
}

async function bareHead(bare: string, branch = 'main'): Promise<string> {
  return (await simpleGit().raw(['--git-dir', bare, 'rev-parse', branch])).trim();
}

async function commitIn(repo: string, name: string, body: string, message: string): Promise<string> {
  await fs.writeFile(path.join(repo, name), body, 'utf8');
  const git = simpleGit(repo);
  await git.add(name);
  await git.commit(message);
  return (await git.revparse(['HEAD'])).trim();
}

/** A project whose `code/` has one commit on `main`, published to `bare`. */
async function projectWithCode(name: string, bare?: string): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/api/projects',
    payload: { name, description: 'pre-loop sync fixture' },
  });
  expect(res.statusCode).toBe(201);
  const id = res.json().id as string;
  createdProjects.push(id);

  const codeDir = paths.codeDir(id);
  // Pin the branch name so the fixture doesn't depend on the host's
  // `init.defaultBranch`. createProject already set a repo-local identity.
  await simpleGit(codeDir).raw(['symbolic-ref', 'HEAD', 'refs/heads/main']);
  await commitIn(codeDir, 'seed.txt', 'seed\n', 'seed');
  if (bare) {
    await simpleGit(codeDir).addRemote('origin', bare);
    await simpleGit(codeDir).push(['origin', 'main']);
  }
  return id;
}

/** Attach `bare` as the project's remote through the real route. */
async function attach(projectId: string, bare: string, opts: { verify?: boolean } = {}): Promise<void> {
  const res = await app.inject({
    method: 'PUT',
    url: `/api/projects/${projectId}/remote`,
    payload: { url: bare, branch: 'main', autoPush: false, verify: opts.verify ?? true },
  });
  expect(res.statusCode).toBe(200);
}

/** A second clone of `bare`, standing in for the server's own checkout. */
async function otherClone(bare: string, name: string): Promise<string> {
  const dir = path.join(BARES_ROOT, name);
  await fs.rm(dir, { recursive: true, force: true });
  await simpleGit().clone(bare, dir);
  await simpleGit(dir).addConfig('user.email', 'test@example.com');
  await simpleGit(dir).addConfig('user.name', 'Test');
  return dir;
}

async function startLoopViaApi(projectId: string, title: string) {
  return app.inject({
    method: 'POST',
    url: `/api/projects/${projectId}/loops`,
    payload: { title, ideaMarkdown: 'Do the thing.' },
  });
}

describe('pre-loop remote sync: orchestrator/preLoopSync.ts', () => {
  beforeAll(async () => {
    await fs.rm(BARES_ROOT, { recursive: true, force: true });
    await fs.mkdir(BARES_ROOT, { recursive: true });
    app = await buildServer();
  });

  afterAll(async () => {
    await app?.close();
    await fs.rm(BARES_ROOT, { recursive: true, force: true });
    for (const id of createdProjects) {
      await fs.rm(paths.projectDir(id), { recursive: true, force: true });
    }
  });

  it('starts the loop untouched when the project has no remote attached', async () => {
    const id = await projectWithCode('preloop no remote');
    const before = await headOf(paths.codeDir(id));

    // No remote block at all: the gate must return before any git or network
    // work, which is also what keeps every other test in this suite offline.
    await expect(ensureCodeLevelWithRemote(id)).resolves.toBeUndefined();

    const res = await startLoopViaApi(id, 'No remote');
    expect(res.statusCode).toBe(201);
    expect(await headOf(paths.codeDir(id))).toBe(before);
  });

  it('starts the loop when code/ and the remote already agree', async () => {
    const bare = await bareAt('equal');
    const id = await projectWithCode('preloop equal', bare);
    await attach(id, bare);
    const before = await headOf(paths.codeDir(id));

    const res = await startLoopViaApi(id, 'Equal');

    expect(res.statusCode).toBe(201);
    expect(await headOf(paths.codeDir(id))).toBe(before);
    expect(await bareHead(bare)).toBe(before);
  });

  it('fast-forwards code/ onto commits pushed from elsewhere, then starts the loop', async () => {
    const bare = await bareAt('behind');
    const id = await projectWithCode('preloop behind', bare);
    await attach(id, bare);

    const other = await otherClone(bare, 'behind-other');
    const theirSha = await commitIn(other, 'from-checkout.txt', 'work\n', 'work from the server checkout');
    await simpleGit(other).push(['origin', 'main']);

    const res = await startLoopViaApi(id, 'Behind');

    expect(res.statusCode).toBe(201);
    expect(await headOf(paths.codeDir(id))).toBe(theirSha);
  });

  it('blocks with dirty-behind when a fast-forward is required but code/ has uncommitted work', async () => {
    const bare = await bareAt('dirty-behind');
    const id = await projectWithCode('preloop dirty behind', bare);
    await attach(id, bare);

    const other = await otherClone(bare, 'dirty-behind-other');
    await commitIn(other, 'from-checkout.txt', 'work\n', 'work from the server checkout');
    await simpleGit(other).push(['origin', 'main']);

    const before = await headOf(paths.codeDir(id));
    await fs.writeFile(path.join(paths.codeDir(id), 'scratch.txt'), 'in progress\n', 'utf8');

    await expect(ensureCodeLevelWithRemote(id)).rejects.toMatchObject({
      name: 'PreLoopSyncError',
      kind: 'dirty-behind',
      statusCode: 409,
    });

    const res = await startLoopViaApi(id, 'Dirty behind');
    expect(res.statusCode).toBe(409);
    expect(res.json().message).toMatch(/uncommitted changes/i);
    // The tree is left exactly as the operator had it — no partial merge.
    expect(await headOf(paths.codeDir(id))).toBe(before);
  });

  it('publishes code/ when it is ahead, then starts the loop', async () => {
    const bare = await bareAt('ahead');
    const id = await projectWithCode('preloop ahead', bare);
    await attach(id, bare);

    // Stands in for a previous loop whose close-of-loop push failed or timed
    // out: not a divergence, and a plain fast-forward push resolves it.
    const mySha = await commitIn(paths.codeDir(id), 'local.txt', 'local\n', 'unpublished loop work');

    const res = await startLoopViaApi(id, 'Ahead');

    expect(res.statusCode).toBe(201);
    expect(await bareHead(bare)).toBe(mySha);
  });

  it('blocks a diverged code/ and leaves every piece of pipeline state untouched', async () => {
    const bare = await bareAt('diverged');
    const id = await projectWithCode('preloop diverged', bare);
    await attach(id, bare);

    const other = await otherClone(bare, 'diverged-other');
    await commitIn(other, 'theirs.txt', 'theirs\n', 'work from the server checkout');
    await simpleGit(other).push(['origin', 'main']);
    const mySha = await commitIn(paths.codeDir(id), 'mine.txt', 'mine\n', 'work from the loop');

    // A pending entry to promote, so the failure has something it could
    // plausibly have half-consumed.
    const entry = await createIdeationEntry(id, { title: 'Diverged idea', body: 'Do the thing.' });
    const historyBefore = await readHistory(id);

    const res = await app.inject({
      method: 'POST',
      url: `/api/projects/${id}/loops`,
      payload: { ideationEntryId: entry.id },
    });

    expect(res.statusCode).toBe(409);
    expect(res.json().message).toMatch(/diverged/i);

    // This block is the point of the case: the gate runs before anything is
    // mutated, so a block has to be a clean no-op. It is the invariant most
    // likely to rot under later edits to startLoop.
    const entries = await listIdeationEntries(id);
    expect(entries.find((e) => e.id === entry.id)?.status).toBe('pending');
    expect(await readHistory(id)).toHaveLength(historyBefore.length);
    expect(await loadState(id)).toBeNull();
    await expect(fs.readdir(paths.loopsDir(id))).resolves.toEqual([]);
    // And code/ itself is untouched — no merge, no rebase, no reset.
    expect(await headOf(paths.codeDir(id))).toBe(mySha);
    expect(await bareHead(bare)).not.toBe(mySha);
  });

  it('blocks when the remote is unreachable rather than starting a loop it cannot publish', async () => {
    const bare = await bareAt('unreachable');
    const id = await projectWithCode('preloop unreachable', bare);
    // verify:false so the attach itself doesn't reject the dead URL — we want
    // a project that is configured and only fails at loop start.
    await attach(id, path.join(BARES_ROOT, 'no-such-repo.git'), { verify: false });

    await expect(ensureCodeLevelWithRemote(id)).rejects.toMatchObject({
      name: 'PreLoopSyncError',
      kind: 'unreachable',
      statusCode: 409,
    });

    const res = await startLoopViaApi(id, 'Unreachable');
    expect(res.statusCode).toBe(409);
    expect(await loadState(id)).toBeNull();
  });

  it('is a subclass of LoopLifecycleError, which is what makes the route return 409', async () => {
    const { LoopLifecycleError } = await import('../src/orchestrator/loopLifecycle.js');
    const err = new PreLoopSyncError('boom', 'diverged');
    expect(err).toBeInstanceOf(LoopLifecycleError);
    expect(err.statusCode).toBe(409);
  });
});
