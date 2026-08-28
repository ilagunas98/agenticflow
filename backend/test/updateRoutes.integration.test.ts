import fs from 'node:fs/promises';
import path from 'node:path';
import simpleGit from 'simple-git';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// Route-level suite over api/routes/update.ts, driven through buildServer() /
// app.inject like remoteRoutes.integration.test.ts. Fully offline: a local bare
// repo stands in for the update source, and LIVE stands in for the checkout the
// server runs from.
//
// The update source is configured by env, which `config.ts` reads once at
// import — so the env has to be set before anything that imports it is loaded.
// Hence the dynamic imports below: static ones would be hoisted above these
// assignments and pick up the real (unset) values.
const ROOT = path.resolve(process.cwd(), 'test', '.tmp-data', 'updateRoutes');
const BARE = path.join(ROOT, 'origin.git');
const LIVE = path.join(ROOT, 'live-repo');
const OTHER = path.join(ROOT, 'other-clone');
const PROJECT_ID = 'test-update-routes-stage';

process.env.MIRROR_REPO_PATH = LIVE;
process.env.MIRROR_BRANCH = 'main';
process.env.UPDATE_ENABLED = 'true';
// Never npm: keeps the suite offline and fast.
process.env.UPDATE_VERIFY_COMMANDS = 'node -e "process.exit(0)"';
process.env.UPDATE_CHECK_TTL_MS = '0';
// A token env var that can never apply to this file-path remote — set
// explicitly so the fixture doesn't depend on whether the developer's own
// backend/.env happens to define one.
process.env.MIRROR_TOKEN_ENV_VAR = 'UPDATE_ROUTES_TEST_TOKEN';

const { buildServer } = await import('../src/api/server.js');
const { invalidateUpdateCache } = await import('../src/update/updateService.js');
const paths = await import('../src/projects/paths.js');

async function headOf(repo: string): Promise<string> {
  return (await simpleGit(repo).revparse(['HEAD'])).trim();
}

async function commitFile(repo: string, name: string, body: string, message: string): Promise<string> {
  await fs.writeFile(path.join(repo, name), body, 'utf8');
  const git = simpleGit(repo);
  await git.add(name);
  await git.commit(message);
  return (await git.revparse(['HEAD'])).trim();
}

async function publishUpdate(subject = 'the incoming change'): Promise<string> {
  const sha = await commitFile(OTHER, 'incoming.txt', `${subject}\n`, subject);
  await simpleGit(OTHER).push(['origin', 'main']);
  return sha;
}

describe('update routes: api/routes/update.ts', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildServer();
  });

  afterAll(async () => {
    await app.close();
    await fs.rm(ROOT, { recursive: true, force: true });
    await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
    await fs.rm(paths.appUpdateDir(), { recursive: true, force: true });
  });

  beforeEach(async () => {
    invalidateUpdateCache();
    await fs.rm(ROOT, { recursive: true, force: true });
    await fs.rm(paths.appUpdateDir(), { recursive: true, force: true });
    await fs.mkdir(BARE, { recursive: true });
    await simpleGit(BARE).init(true, ['--initial-branch=main']);

    await fs.mkdir(LIVE, { recursive: true });
    const git = simpleGit(LIVE);
    await git.init(false, ['--initial-branch=main']);
    await git.addConfig('user.email', 'test@example.com');
    await git.addConfig('user.name', 'Test');
    await commitFile(LIVE, 'seed.txt', 'seed\n', 'seed');
    await git.addRemote('origin', BARE);
    await git.push(['origin', 'main']);

    await simpleGit().clone(BARE, OTHER);
    await simpleGit(OTHER).addConfig('user.email', 'test@example.com');
    await simpleGit(OTHER).addConfig('user.name', 'Test');
  });

  afterEach(async () => {
    await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
  });

  it('reports no update available as a normal 200, because the GUI polls it', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/app/update' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ available: false, behind: 0, blockers: [] });
  });

  it('reports the incoming commits once the update source moves ahead', async () => {
    const target = await publishUpdate('add a thing');

    const res = await app.inject({ method: 'GET', url: '/api/app/update?refresh=true' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ available: true, behind: 1, targetSha: target });
    expect(res.json().commits[0].subject).toBe('add a thing');
  });

  it('serves patch notes for the pending update', async () => {
    await publishUpdate('add a thing');

    const res = await app.inject({ method: 'GET', url: '/api/app/update/notes' });

    expect(res.statusCode).toBe(200);
    // No generator is registered outside index.ts, so this is the commit list.
    expect(res.json().generated).toBe(false);
    expect(res.json().markdown).toContain('add a thing');
  });

  it('applies the update and moves the checkout onto the incoming commit', async () => {
    const target = await publishUpdate();

    const res = await app.inject({
      method: 'POST',
      url: '/api/app/update/apply',
      payload: { targetSha: target },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, phase: 'applied', toSha: target });
    expect(await headOf(LIVE)).toBe(target);
  });

  it('reports the applied update on the status route the GUI polls across the restart', async () => {
    const target = await publishUpdate();
    await app.inject({ method: 'POST', url: '/api/app/update/apply', payload: { targetSha: target } });

    const res = await app.inject({ method: 'GET', url: '/api/app/update/status' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ phase: 'applied', toSha: target });
  });

  it('returns 409 with a machine-readable kind when the checkout is dirty', async () => {
    const target = await publishUpdate();
    const before = await headOf(LIVE);
    await fs.writeFile(path.join(LIVE, 'scratch.txt'), 'in progress\n', 'utf8');

    const res = await app.inject({
      method: 'POST',
      url: '/api/app/update/apply',
      payload: { targetSha: target },
    });

    expect(res.statusCode).toBe(409);
    expect(res.json().kind).toBe('blocked');
    expect(res.json().blockers).toContain('dirty');
    expect(await headOf(LIVE)).toBe(before);
  });

  it('returns 409 when the remote moved past the commit the user approved', async () => {
    const approved = await publishUpdate();
    await commitFile(OTHER, 'later.txt', 'later\n', 'a commit the user never saw');
    await simpleGit(OTHER).push(['origin', 'main']);

    const res = await app.inject({
      method: 'POST',
      url: '/api/app/update/apply',
      payload: { targetSha: approved },
    });

    expect(res.statusCode).toBe(409);
    expect(res.json().kind).toBe('target-moved');
  });

  it('returns 422 with the failing command output when verification fails', async () => {
    const target = await publishUpdate();
    const before = await headOf(LIVE);

    const res = await app.inject({
      method: 'POST',
      url: '/api/app/update/apply',
      payload: { targetSha: target, verifyCommands: ['node -e "console.error(\'nope\'); process.exit(1)"'] },
    });

    expect(res.statusCode).toBe(422);
    expect(res.json().kind).toBe('verification-failed');
    expect(res.json().verification.at(-1).output).toContain('nope');
    expect(await headOf(LIVE)).toBe(before);
  });

  it('blocks the update while a Claude stage is still running', async () => {
    await publishUpdate();
    const created = await app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { name: 'Test Update Routes Stage', description: 'fixture' },
    });
    expect(created.statusCode).toBe(201);
    const projectId = created.json().id;

    const loop = await app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/loops`,
      payload: { title: 'a loop', ideaMarkdown: 'do something' },
    });
    expect(loop.statusCode).toBe(201);
    // No handler is registered in tests, so the stage stays `running` — exactly
    // the state a real Claude subprocess would hold it in.
    const started = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/stage/start` });
    expect(started.json().currentStatus).toBe('running');

    const res = await app.inject({ method: 'GET', url: '/api/app/update?refresh=true' });

    expect(res.json().blockers).toContain('stage-running');
    expect(res.json().runningStages[0]).toMatchObject({ projectId });
  });
});
