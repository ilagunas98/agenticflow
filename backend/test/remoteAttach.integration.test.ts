import fs from 'node:fs/promises';
import path from 'node:path';
import simpleGit from 'simple-git';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server.js';
import * as paths from '../src/projects/paths.js';
import { getProject } from '../src/projects/projectStore.js';

/**
 * Covers attaching a remote *at creation time* (`POST /api/projects` with a
 * `remote` block — api/routes/projects.ts's `attachRemoteOnCreate`) and the
 * branch resolution both that and `PUT /:id/remote` do when the caller doesn't
 * name a branch. Fully offline: every "remote" is a local bare repo under this
 * file's own temp dir. This file owns its own project ids and its own bare-repo
 * subtree of test/.tmp-data, and afterAll removes only those.
 */
const PROJECT_EMPTY = 'test-remote-attach-empty';
const PROJECT_ADOPT = 'test-remote-attach-adopt';
const PROJECT_MASTER = 'test-remote-attach-master';
const PROJECT_UNREACHABLE = 'test-remote-attach-unreachable';
const ALL_PROJECT_IDS = [PROJECT_EMPTY, PROJECT_ADOPT, PROJECT_MASTER, PROJECT_UNREACHABLE];

const BARES_ROOT = path.resolve(process.cwd(), 'test', '.tmp-data', 'remoteAttach-bares');

/** A bare repo holding one commit on `branch`, standing in for a real remote. */
async function makeBareWithHistory(label: string, branch: string): Promise<string> {
  const scratch = path.join(BARES_ROOT, `${label}-scratch`);
  const bare = path.join(BARES_ROOT, `${label}-bare`);
  await fs.mkdir(scratch, { recursive: true });
  const git = simpleGit(scratch);
  await git.init();
  await git.addConfig('user.name', 'Test User');
  await git.addConfig('user.email', 'test@example.com');
  await fs.writeFile(path.join(scratch, 'seed.txt'), 'seeded content\n', 'utf8');
  await git.add('seed.txt');
  await git.commit('seed commit');
  // Pin the branch name explicitly: the host's init.defaultBranch is not ours to assume.
  await git.raw(['branch', '-M', branch]);
  await simpleGit().clone(scratch, bare, ['--bare']);
  return bare;
}

async function makeEmptyBare(label: string): Promise<string> {
  const bare = path.join(BARES_ROOT, `${label}-bare`);
  await fs.mkdir(bare, { recursive: true });
  await simpleGit(bare).init(true);
  return bare;
}

async function listRemoteNames(projectId: string): Promise<string[]> {
  const remotes = await simpleGit(paths.codeDir(projectId)).getRemotes(false);
  return remotes.map((r) => r.name);
}

describe('attaching a remote at project creation: api/routes/projects.ts', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    for (const id of ALL_PROJECT_IDS) {
      await fs.rm(paths.projectDir(id), { recursive: true, force: true });
    }
    await fs.rm(BARES_ROOT, { recursive: true, force: true });
    await fs.mkdir(BARES_ROOT, { recursive: true });
    app = await buildServer();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    for (const id of ALL_PROJECT_IDS) {
      await fs.rm(paths.projectDir(id), { recursive: true, force: true });
    }
    await fs.rm(BARES_ROOT, { recursive: true, force: true });
  });

  it('attaches an empty remote without adopting anything', async () => {
    const bare = await makeEmptyBare('empty');
    const res = await app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { name: 'Test Remote Attach Empty', description: 'fixture', remote: { url: bare } },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.id).toBe(PROJECT_EMPTY);
    expect(body.remoteError).toBeUndefined();
    expect(body.remote).toMatchObject({ url: bare, remoteName: 'origin', autoPush: false });

    // Persisted, and reflected in the list endpoint's hasRemote badge input.
    expect((await getProject(PROJECT_EMPTY)).remote?.url).toBe(bare);
    const list = await app.inject({ method: 'GET', url: '/api/projects' });
    const summary = list.json().find((p: { id: string }) => p.id === PROJECT_EMPTY);
    expect(summary.hasRemote).toBe(true);
  });

  it('adopts an existing remote history into the new project code/', async () => {
    const bare = await makeBareWithHistory('adopt', 'main');
    const res = await app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { name: 'Test Remote Attach Adopt', description: 'fixture', remote: { url: bare } },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().remoteError).toBeUndefined();
    expect(res.json().remote.branch).toBe('main');

    const seeded = await fs.readFile(path.join(paths.codeDir(PROJECT_ADOPT), 'seed.txt'), 'utf8');
    expect(seeded).toBe('seeded content\n');
  });

  it("follows the remote's own default branch when none is given (a `master` repo)", async () => {
    const bare = await makeBareWithHistory('master', 'master');
    const res = await app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { name: 'Test Remote Attach Master', description: 'fixture', remote: { url: bare } },
    });
    expect(res.statusCode).toBe(201);
    // Regression: this used to assume `main` and die on "couldn't find remote ref".
    expect(res.json().remoteError).toBeUndefined();
    expect(res.json().remote.branch).toBe('master');

    const seeded = await fs.readFile(path.join(paths.codeDir(PROJECT_MASTER), 'seed.txt'), 'utf8');
    expect(seeded).toBe('seeded content\n');
    expect((await simpleGit(paths.codeDir(PROJECT_MASTER)).branch()).current).toBe('master');
  });

  it('an unreachable remote still creates the project, reports remoteError, and leaves no dangling remote', async () => {
    const missing = path.join(BARES_ROOT, 'does-not-exist-bare');
    const res = await app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { name: 'Test Remote Attach Unreachable', description: 'fixture', remote: { url: missing } },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().id).toBe(PROJECT_UNREACHABLE);
    expect(res.json().remote).toBeUndefined();
    expect(typeof res.json().remoteError).toBe('string');

    expect((await getProject(PROJECT_UNREACHABLE)).remote).toBeUndefined();
    expect(await listRemoteNames(PROJECT_UNREACHABLE)).toEqual([]);

    // A later PUT against a good remote must still work on the same project.
    const bare = await makeBareWithHistory('recover', 'master');
    const put = await app.inject({
      method: 'PUT',
      url: `/api/projects/${PROJECT_UNREACHABLE}/remote`,
      payload: { url: bare },
    });
    expect(put.statusCode).toBe(200);
    // code/ is still empty here, so the branch comes from the remote's HEAD.
    expect(put.json().remote.branch).toBe('master');
  });
});
