import fs from 'node:fs/promises';
import path from 'node:path';
import simpleGit from 'simple-git';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server.js';
import { commitWorkingTree } from '../src/git/workingTreeCommit.js';
import { saveState } from '../src/orchestrator/pipelineStore.js';
import * as paths from '../src/projects/paths.js';

// Covers the auto-commit that runs ahead of every push (git/workingTreeCommit.ts)
// and its wiring into POST /:id/remote/push. Fully offline: the "remote" is a
// local bare repo, and no CommitMessageGenerator is ever registered, so every
// commit here takes the mechanical fallback rather than spawning Claude —
// mirroring how the suggestion generator stays unregistered outside index.ts.
// This file owns its own project ids and its own bare-repo subtree.
const PROJECT_COMMIT = 'test-wtc-commit';
const PROJECT_SECRET = 'test-wtc-secret';
const PROJECT_RUNNING = 'test-wtc-running';
const ALL_PROJECT_IDS = [PROJECT_COMMIT, PROJECT_SECRET, PROJECT_RUNNING];

const BARES_ROOT = path.resolve(process.cwd(), 'test', '.tmp-data', 'workingTreeCommit-bares');
const BARE_COMMIT = path.join(BARES_ROOT, 'bare-commit');

async function createProjectViaApi(app: FastifyInstance, id: string, name: string): Promise<void> {
  const res = await app.inject({ method: 'POST', url: '/api/projects', payload: { name, description: 'fixture' } });
  expect(res.statusCode).toBe(201);
  expect(res.json().id).toBe(id);
}

async function commitFileInCode(projectId: string, fileName: string, content: string, message: string): Promise<string> {
  const codeDir = paths.codeDir(projectId);
  await fs.writeFile(path.join(codeDir, fileName), content, 'utf8');
  const git = simpleGit(codeDir);
  await git.add(fileName);
  await git.commit(message);
  return (await git.revparse(['HEAD'])).trim();
}

async function writeInCode(projectId: string, fileName: string, content: string): Promise<void> {
  const full = path.join(paths.codeDir(projectId), fileName);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, content, 'utf8');
}

async function bareRevParse(bare: string, branch: string): Promise<string> {
  return (await simpleGit().raw(['--git-dir', bare, 'rev-parse', branch])).trim();
}

describe('auto-commit before push: git/workingTreeCommit.ts', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    for (const id of ALL_PROJECT_IDS) {
      await fs.rm(paths.projectDir(id), { recursive: true, force: true });
    }
    await fs.rm(BARES_ROOT, { recursive: true, force: true });
    await fs.mkdir(BARE_COMMIT, { recursive: true });
    await simpleGit(BARE_COMMIT).init(true);

    app = await buildServer();
    await app.ready();

    await createProjectViaApi(app, PROJECT_COMMIT, 'Test WTC Commit');
    await createProjectViaApi(app, PROJECT_SECRET, 'Test WTC Secret');
    await createProjectViaApi(app, PROJECT_RUNNING, 'Test WTC Running');
  });

  afterAll(async () => {
    await app.close();
    for (const id of ALL_PROJECT_IDS) {
      await fs.rm(paths.projectDir(id), { recursive: true, force: true });
    }
    await fs.rm(BARES_ROOT, { recursive: true, force: true });
  });

  it('reports "clean" and commits nothing when there is no loose work', async () => {
    await commitFileInCode(PROJECT_COMMIT, 'a.txt', 'one\n', 'initial commit');
    const result = await commitWorkingTree(PROJECT_COMMIT);
    expect(result).toEqual({ committed: false, skipped: 'clean' });
  });

  it('commits a dirty tree and lands it on the remote through POST /remote/push', async () => {
    const baseSha = await commitFileInCode(PROJECT_COMMIT, 'b.txt', 'two\n', 'second commit');

    const put = await app.inject({
      method: 'PUT',
      url: `/api/projects/${PROJECT_COMMIT}/remote`,
      payload: { url: BARE_COMMIT, branch: 'main', autoPush: false },
    });
    expect(put.statusCode).toBe(200);

    // Loose work of every shape the guard has to handle: a modification, a
    // brand-new untracked file, and a deletion.
    await writeInCode(PROJECT_COMMIT, 'b.txt', 'two, edited\n');
    await writeInCode(PROJECT_COMMIT, 'c.txt', 'three\n');
    await fs.rm(path.join(paths.codeDir(PROJECT_COMMIT), 'a.txt'));

    const push = await app.inject({ method: 'POST', url: `/api/projects/${PROJECT_COMMIT}/remote/push`, payload: {} });
    expect(push.statusCode).toBe(200);
    const body = push.json();
    expect(body.committed).toBe(true);
    expect(body.commitFileCount).toBe(3);
    expect(body.pushed).toBe(true);
    // No generator is registered in tests, so this is the mechanical summary.
    expect(body.commitMessage).toContain('3 uncommitted changes');

    // The commit is a real child of the previous head, and it is what reached
    // the bare repo — the whole point of the feature.
    expect(body.commitSha).not.toBe(baseSha);
    expect(await bareRevParse(BARE_COMMIT, 'main')).toBe(body.commitSha);

    const codeGit = simpleGit(paths.codeDir(PROJECT_COMMIT));
    expect((await codeGit.status()).isClean()).toBe(true);

    // ...and the outcome is persisted for the panel to render.
    const get = await app.inject({ method: 'GET', url: `/api/projects/${PROJECT_COMMIT}/remote` });
    expect(get.json().remote.lastPush).toMatchObject({
      ok: true,
      pushed: true,
      dirty: true,
      committed: { sha: body.commitSha, fileCount: 3 },
    });
  });

  it('aborts the push with 409 and commits nothing when a credential-shaped file is loose', async () => {
    await commitFileInCode(PROJECT_SECRET, 'a.txt', 'one\n', 'initial commit');
    const put = await app.inject({
      method: 'PUT',
      url: `/api/projects/${PROJECT_SECRET}/remote`,
      payload: { url: BARE_COMMIT, branch: 'secret-branch', autoPush: false },
    });
    expect(put.statusCode).toBe(200);

    await writeInCode(PROJECT_SECRET, 'src/app.ts', 'export const x = 1;\n');
    await writeInCode(PROJECT_SECRET, '.env', 'GITHUB_TOKEN=ghp_realtokenvalue\n');

    const push = await app.inject({ method: 'POST', url: `/api/projects/${PROJECT_SECRET}/remote/push`, payload: {} });
    expect(push.statusCode).toBe(409);
    expect(push.json().kind).toBe('blocked-paths');
    expect(push.json().blocked).toEqual(['.env']);

    // Fail closed: the innocent file must NOT have been committed either. A
    // partial commit would have published src/app.ts while implying safety.
    const codeGit = simpleGit(paths.codeDir(PROJECT_SECRET));
    expect((await codeGit.status()).isClean()).toBe(false);
    expect((await codeGit.log()).all).toHaveLength(1);

    // Nothing was attempted against the remote, so this is not recorded as a
    // failed push — the branch was never created.
    await expect(bareRevParse(BARE_COMMIT, 'secret-branch')).rejects.toThrow();
    const get = await app.inject({ method: 'GET', url: `/api/projects/${PROJECT_SECRET}/remote` });
    expect(get.json().remote.lastPush).toBeUndefined();
  });

  it('skips the commit entirely while a stage is running', async () => {
    await commitFileInCode(PROJECT_RUNNING, 'a.txt', 'one\n', 'initial commit');
    await writeInCode(PROJECT_RUNNING, 'half-written.ts', 'export const partial = ');

    // A project with no loop started yet has no state.json at all, so write
    // the running state directly rather than mutating one that isn't there.
    await saveState({
      projectId: PROJECT_RUNNING,
      currentLoopId: 'loop-0001',
      currentStage: 'IMPLEMENTATION',
      currentStatus: 'running',
      updatedAt: new Date().toISOString(),
    });

    const result = await commitWorkingTree(PROJECT_RUNNING);
    expect(result).toEqual({ committed: false, skipped: 'stage-running' });

    // The half-written file is still uncommitted, exactly as the stage left it.
    const codeGit = simpleGit(paths.codeDir(PROJECT_RUNNING));
    expect((await codeGit.status()).isClean()).toBe(false);
    expect((await codeGit.log()).all).toHaveLength(1);
  });
});
