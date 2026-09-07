import fs from 'node:fs/promises';
import path from 'node:path';
import simpleGit from 'simple-git';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server.js';
import * as paths from '../src/projects/paths.js';

// Route-level suite over api/routes/remote.ts, driven entirely through
// buildServer()/app.inject (see fullLoop.integration.test.ts / suggestions.
// integration.test.ts for the established pattern). Fully offline: every
// "remote" is a local bare repo created with `simpleGit().init(true)` under
// this file's own temp dir, whose filesystem path stands in for the remote
// URL. This file owns its own project ids and its own bare-repo subtree of
// test/.tmp-data, and afterAll removes only those — never the shared DATA_DIR.
const PROJECT_MAIN = 'test-remote-routes-main';
const PROJECT_NO_REMOTE = 'test-remote-routes-none';
const PROJECT_ADOPT = 'test-remote-routes-adopt';
const PROJECT_ADOPT_BROWSER_SHAPE = 'test-remote-routes-adopt-browser-shape';
const PROJECT_DELETE_BROWSER_SHAPE = 'test-remote-routes-delete-browser-shape';
const PROJECT_REATTACH = 'test-remote-routes-reattach';
const PROJECT_NOOP = 'test-remote-routes-noop';
const UNKNOWN_PROJECT_ID = 'test-remote-routes-does-not-exist';
const ALL_PROJECT_IDS = [
  PROJECT_MAIN,
  PROJECT_NO_REMOTE,
  PROJECT_ADOPT,
  PROJECT_ADOPT_BROWSER_SHAPE,
  PROJECT_DELETE_BROWSER_SHAPE,
  PROJECT_REATTACH,
  PROJECT_NOOP,
];

const BARES_ROOT = path.resolve(process.cwd(), 'test', '.tmp-data', 'remoteRoutes-bares');
const BARE_MAIN = path.join(BARES_ROOT, 'bare-main');
const ADOPT_SCRATCH = path.join(BARES_ROOT, 'adopt-scratch');
const BARE_ADOPT = path.join(BARES_ROOT, 'bare-adopt');
const ADOPT_BROWSER_SHAPE_SCRATCH = path.join(BARES_ROOT, 'adopt-browser-shape-scratch');
const BARE_ADOPT_BROWSER_SHAPE = path.join(BARES_ROOT, 'bare-adopt-browser-shape');
const BARE_REATTACH = path.join(BARES_ROOT, 'bare-reattach');
const BARE_NOOP = path.join(BARES_ROOT, 'bare-noop');

const TOKEN_ENV_VAR = 'REMOTE_ROUTES_TEST_TOKEN';

// A real browser fetch() (frontend/src/api/client.ts) always sends
// `Content-Type: application/json` on a non-GET/HEAD call, and — since the
// fix for the empty-JSON-body bug — always pairs it with a body, defaulting
// to '{}' when the call site has none of its own. Neither adoptRemote's nor
// deleteRemote's route handler reads `request.body` (both only use
// `request.params`), so this is the exact shape worth asserting reachable:
// it proves the route survives Fastify's body-parsing under the real
// client's request shape, not just under app.inject()'s header-less default
// (which takes a different, non-representative body-parsing path).
const BROWSER_LIKE_EMPTY_JSON = { headers: { 'content-type': 'application/json' }, payload: '{}' };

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

/** `git --git-dir=<bare> rev-parse <branch>`, matching a bare repo's own on-disk ref. */
async function bareRevParse(bare: string, branch: string): Promise<string> {
  const out = await simpleGit().raw(['--git-dir', bare, 'rev-parse', branch]);
  return out.trim();
}

describe('remote routes: api/routes/remote.ts', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    for (const id of ALL_PROJECT_IDS) {
      await fs.rm(paths.projectDir(id), { recursive: true, force: true });
    }
    await fs.rm(paths.projectDir(UNKNOWN_PROJECT_ID), { recursive: true, force: true });
    await fs.rm(BARES_ROOT, { recursive: true, force: true });
    await fs.mkdir(BARES_ROOT, { recursive: true });

    await fs.mkdir(BARE_MAIN, { recursive: true });
    await simpleGit(BARE_MAIN).init(true);
    await fs.mkdir(BARE_REATTACH, { recursive: true });
    await simpleGit(BARE_REATTACH).init(true);
    await fs.mkdir(BARE_NOOP, { recursive: true });
    await simpleGit(BARE_NOOP).init(true);

    app = await buildServer();
    await app.ready();

    await createProjectViaApi(app, PROJECT_MAIN, 'Test Remote Routes Main');
    await createProjectViaApi(app, PROJECT_NO_REMOTE, 'Test Remote Routes None');
    await createProjectViaApi(app, PROJECT_ADOPT, 'Test Remote Routes Adopt');
    await createProjectViaApi(app, PROJECT_ADOPT_BROWSER_SHAPE, 'Test Remote Routes Adopt Browser Shape');
    await createProjectViaApi(app, PROJECT_DELETE_BROWSER_SHAPE, 'Test Remote Routes Delete Browser Shape');
    await createProjectViaApi(app, PROJECT_REATTACH, 'Test Remote Routes Reattach');
    await createProjectViaApi(app, PROJECT_NOOP, 'Test Remote Routes Noop');
  });

  afterAll(async () => {
    await app.close();
    for (const id of ALL_PROJECT_IDS) {
      await fs.rm(paths.projectDir(id), { recursive: true, force: true });
    }
    await fs.rm(BARES_ROOT, { recursive: true, force: true });
  });

  // Regression: a push that moves nothing used to persist `lastPush.ok: true`
  // with no way to tell it apart from a real push, so the GUI rendered a
  // no-op exactly like a successful publish (see LastPush in RemotePanel).
  // `pushed`/`dirty` are persisted so that distinction survives into the UI.
  //
  // Note a *dirty* tree no longer reaches this state: auto-commit
  // (git/workingTreeCommit.ts) commits it first, so the push moves the branch.
  // A clean tree already in sync with the remote is now the only way to get a
  // genuine no-op — see workingTreeCommit.integration.test.ts for the
  // commit-then-push path.
  it('records pushed:false for a no-op push over a clean, already-published tree', async () => {
    const sha = await commitFileInCode(PROJECT_NOOP, 'a.txt', 'hello\n', 'initial commit');

    const put = await app.inject({
      method: 'PUT',
      url: `/api/projects/${PROJECT_NOOP}/remote`,
      payload: { url: BARE_NOOP, branch: 'main', autoPush: false },
    });
    expect(put.statusCode).toBe(200);

    const first = await app.inject({ method: 'POST', url: `/api/projects/${PROJECT_NOOP}/remote/push`, payload: {} });
    expect(first.statusCode).toBe(200);
    expect(first.json().pushed).toBe(true);
    expect(first.json().committed).toBe(false);
    expect(await bareRevParse(BARE_NOOP, 'main')).toBe(sha);

    const afterFirst = await app.inject({ method: 'GET', url: `/api/projects/${PROJECT_NOOP}/remote` });
    expect(afterFirst.json().remote.lastPush).toMatchObject({ ok: true, pushed: true, dirty: false });

    // Nothing has changed since, so there is nothing to commit and nothing to
    // publish — git exits 0 having moved no ref.
    const second = await app.inject({ method: 'POST', url: `/api/projects/${PROJECT_NOOP}/remote/push`, payload: {} });
    expect(second.statusCode).toBe(200);
    expect(second.json().pushed).toBe(false);
    expect(second.json().dirty).toBe(false);
    expect(second.json().commitSkipped).toBe('clean');

    const afterSecond = await app.inject({ method: 'GET', url: `/api/projects/${PROJECT_NOOP}/remote` });
    expect(afterSecond.json().remote.lastPush).toMatchObject({ ok: true, pushed: false, dirty: false });
    expect(afterSecond.json().remote.lastPush.committed).toBeUndefined();

    // The remote is untouched by the no-op.
    expect(await bareRevParse(BARE_NOOP, 'main')).toBe(sha);
  });

  it('404s for an unknown project id', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/projects/${UNKNOWN_PROJECT_ID}/remote` });
    expect(res.statusCode).toBe(404);
  });

  it('GET on an unconfigured project returns 200 { configured: false }, not 404', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/projects/${PROJECT_NO_REMOTE}/remote` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ configured: false });
  });

  it('400s on a URL with embedded credentials', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: `/api/projects/${PROJECT_MAIN}/remote`,
      payload: { url: 'https://user:token@example.invalid/repo.git' },
    });
    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.statusCode).toBe(400);
    expect(typeof body.error).toBe('string');
    expect(body.message).toBeTruthy();

    // The rejected call must not have persisted anything.
    const after = await app.inject({ method: 'GET', url: `/api/projects/${PROJECT_MAIN}/remote` });
    expect(after.json()).toEqual({ configured: false });
  });

  it('400s when tokenEnvVar names an unset environment variable', async () => {
    const unsetVar = 'REMOTE_ROUTES_TEST_DEFINITELY_UNSET';
    expect(process.env[unsetVar]).toBeUndefined();

    const res = await app.inject({
      method: 'PUT',
      url: `/api/projects/${PROJECT_MAIN}/remote`,
      payload: { url: 'https://example.invalid/owner/repo.git', tokenEnvVar: unsetVar, verify: false },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().message).toContain(unsetVar);
  });

  it('round trip: PUT -> GET -> push -> DELETE, landing the sha in the bare repo', async () => {
    const sha = await commitFileInCode(PROJECT_MAIN, 'a.txt', 'hello from main\n', 'initial commit');

    const put = await app.inject({
      method: 'PUT',
      url: `/api/projects/${PROJECT_MAIN}/remote`,
      // Explicit branch: push targets refs/heads/<branch> via an explicit
      // refspec regardless of code/'s actual local branch name (which
      // depends on the host's git init.defaultBranch), so pin it here for a
      // deterministic assertion below rather than asserting on that host default.
      payload: { url: BARE_MAIN, branch: 'main', autoPush: false },
    });
    expect(put.statusCode).toBe(200);
    const putBody = put.json();
    expect(putBody.configured).toBe(true);
    expect(putBody.remote.url).toBe(BARE_MAIN);
    expect(putBody.remote.branch).toBe('main');
    expect(putBody.status).toMatchObject({ branch: 'main' });

    const get = await app.inject({ method: 'GET', url: `/api/projects/${PROJECT_MAIN}/remote` });
    expect(get.statusCode).toBe(200);
    expect(get.json().configured).toBe(true);
    expect(get.json().remote.branch).toBe('main');

    const push = await app.inject({ method: 'POST', url: `/api/projects/${PROJECT_MAIN}/remote/push`, payload: {} });
    expect(push.statusCode).toBe(200);
    const pushBody = push.json();
    expect(pushBody.pushed).toBe(true);
    expect(pushBody.sha).toBe(sha);
    expect(pushBody.branch).toBe('main');
    expect(pushBody.dirty).toBe(false);

    expect(await bareRevParse(BARE_MAIN, 'main')).toBe(sha);

    // Secret-safety invariant: code/'s on-disk git config must never carry a
    // credential, even though this push used no token.
    const configRaw = await fs.readFile(path.join(paths.codeDir(PROJECT_MAIN), '.git', 'config'), 'utf8');
    expect(configRaw).not.toMatch(/:\/\/[^\s]*@/);

    const refreshed = await app.inject({ method: 'GET', url: `/api/projects/${PROJECT_MAIN}/remote?refresh=true` });
    expect(refreshed.statusCode).toBe(200);
    expect(refreshed.json().status.ahead).toBe(0);
    expect(refreshed.json().status.behind).toBe(0);
    expect(refreshed.json().status.hasUpstreamRef).toBe(true);

    const del = await app.inject({ method: 'DELETE', url: `/api/projects/${PROJECT_MAIN}/remote` });
    expect(del.statusCode).toBe(204);

    const afterDelete = await app.inject({ method: 'GET', url: `/api/projects/${PROJECT_MAIN}/remote` });
    expect(afterDelete.json()).toEqual({ configured: false });
  });

  it('never leaks a tokenEnvVar-resolved secret into any response body', async () => {
    const secret = 'super-secret-route-token-value';
    process.env[TOKEN_ENV_VAR] = secret;
    try {
      // verify: false — this points at a non-routable host, and verifying it
      // would mean a real network call, which this suite must never make.
      const put = await app.inject({
        method: 'PUT',
        url: `/api/projects/${PROJECT_MAIN}/remote`,
        payload: {
          url: 'https://example.invalid/owner/repo.git',
          tokenEnvVar: TOKEN_ENV_VAR,
          verify: false,
        },
      });
      expect(put.statusCode).toBe(200);
      expect(put.body).not.toContain(secret);

      const get = await app.inject({ method: 'GET', url: `/api/projects/${PROJECT_MAIN}/remote` });
      expect(get.statusCode).toBe(200);
      expect(get.body).not.toContain(secret);

      const del = await app.inject({ method: 'DELETE', url: `/api/projects/${PROJECT_MAIN}/remote` });
      expect(del.statusCode).toBe(204);
    } finally {
      delete process.env[TOKEN_ENV_VAR];
    }
    expect(process.env[TOKEN_ENV_VAR]).toBeUndefined();
  });

  it('POST /remote/adopt seeds an empty project code/ from a bare repo holding one commit', async () => {
    await fs.mkdir(ADOPT_SCRATCH, { recursive: true });
    const scratchGit = simpleGit(ADOPT_SCRATCH);
    await scratchGit.init();
    await scratchGit.addConfig('user.name', 'Test User');
    await scratchGit.addConfig('user.email', 'test@example.com');
    await fs.writeFile(path.join(ADOPT_SCRATCH, 'seed.txt'), 'seeded content\n', 'utf8');
    await scratchGit.add('seed.txt');
    await scratchGit.commit('seed commit');
    const scratchBranch = (await scratchGit.branch()).current;

    await simpleGit().clone(ADOPT_SCRATCH, BARE_ADOPT, ['--bare']);

    // code/ must still be empty before we adopt.
    expect(await fs.readdir(paths.codeDir(PROJECT_ADOPT))).not.toContain('seed.txt');

    const put = await app.inject({
      method: 'PUT',
      url: `/api/projects/${PROJECT_ADOPT}/remote`,
      payload: { url: BARE_ADOPT, branch: scratchBranch },
    });
    expect(put.statusCode).toBe(200);

    const adopt = await app.inject({ method: 'POST', url: `/api/projects/${PROJECT_ADOPT}/remote/adopt` });
    expect(adopt.statusCode).toBe(200);
    const adoptBody = adopt.json();
    expect(adoptBody.configured).toBe(true);
    expect(adoptBody.status.branch).toBe(scratchBranch);

    const seeded = await fs.readFile(path.join(paths.codeDir(PROJECT_ADOPT), 'seed.txt'), 'utf8');
    expect(seeded).toBe('seeded content\n');

    const codeGit = simpleGit(paths.codeDir(PROJECT_ADOPT));
    expect((await codeGit.branch()).current).toBe(scratchBranch);
  });

  // Regression coverage for the bug fixed in frontend/src/api/client.ts:
  // adoptRemote() used to send `Content-Type: application/json` with no body
  // at all, which Fastify rejects at the body-parser layer before this route
  // (which reads only `request.params`, never `request.body`) ever runs. The
  // header-less app.inject() call above never exercised that path. This
  // asserts the route is reachable under the real client's current request
  // shape (content-type header + a default '{}' body), asserting the same
  // 200 success status as the header-less adopt test above.
  it('POST /remote/adopt 200s under the browser client shape: content-type: application/json + an empty-object body', async () => {
    await fs.mkdir(ADOPT_BROWSER_SHAPE_SCRATCH, { recursive: true });
    const scratchGit = simpleGit(ADOPT_BROWSER_SHAPE_SCRATCH);
    await scratchGit.init();
    await scratchGit.addConfig('user.name', 'Test User');
    await scratchGit.addConfig('user.email', 'test@example.com');
    await fs.writeFile(path.join(ADOPT_BROWSER_SHAPE_SCRATCH, 'seed.txt'), 'seeded content\n', 'utf8');
    await scratchGit.add('seed.txt');
    await scratchGit.commit('seed commit');
    const scratchBranch = (await scratchGit.branch()).current;

    await simpleGit().clone(ADOPT_BROWSER_SHAPE_SCRATCH, BARE_ADOPT_BROWSER_SHAPE, ['--bare']);

    const put = await app.inject({
      method: 'PUT',
      url: `/api/projects/${PROJECT_ADOPT_BROWSER_SHAPE}/remote`,
      payload: { url: BARE_ADOPT_BROWSER_SHAPE, branch: scratchBranch },
    });
    expect(put.statusCode).toBe(200);

    const adopt = await app.inject({
      method: 'POST',
      url: `/api/projects/${PROJECT_ADOPT_BROWSER_SHAPE}/remote/adopt`,
      ...BROWSER_LIKE_EMPTY_JSON,
    });
    expect(adopt.statusCode).toBe(200);
    expect(adopt.json().configured).toBe(true);
  });

  // Regression coverage for the same bug on deleteRemote(): the route reads
  // only `request.params`, so it never needed the old client's body — but
  // Fastify's body parser rejected the declared-but-empty content-type before
  // the route ever ran. Asserts the same 204 the header-less DELETE calls
  // elsewhere in this file already assert.
  it('DELETE /remote 204s under the browser client shape: content-type: application/json + an empty-object body', async () => {
    const del = await app.inject({
      method: 'DELETE',
      url: `/api/projects/${PROJECT_DELETE_BROWSER_SHAPE}/remote`,
      ...BROWSER_LIKE_EMPTY_JSON,
    });
    expect(del.statusCode).toBe(204);
  });

  it('re-attaching the same target keeps lastPush; renaming the remote leaves no stale entry behind', async () => {
    await commitFileInCode(PROJECT_REATTACH, 'a.txt', 'hello\n', 'initial commit');

    const put = await app.inject({
      method: 'PUT',
      url: `/api/projects/${PROJECT_REATTACH}/remote`,
      payload: { url: BARE_REATTACH, branch: 'main', autoPush: false },
    });
    expect(put.statusCode).toBe(200);

    const push = await app.inject({ method: 'POST', url: `/api/projects/${PROJECT_REATTACH}/remote/push`, payload: {} });
    expect(push.statusCode).toBe(200);
    const afterPush = await app.inject({ method: 'GET', url: `/api/projects/${PROJECT_REATTACH}/remote` });
    expect(afterPush.json().remote.lastPush.ok).toBe(true);

    // Same target, only autoPush flipped (the GUI's Edit flow): the push
    // history is about this same branch, so it must survive.
    const edit = await app.inject({
      method: 'PUT',
      url: `/api/projects/${PROJECT_REATTACH}/remote`,
      payload: { url: BARE_REATTACH, branch: 'main', autoPush: true },
    });
    expect(edit.statusCode).toBe(200);
    expect(edit.json().remote.autoPush).toBe(true);
    expect(edit.json().remote.lastPush?.ok).toBe(true);

    // Renaming the remote must not leave the old name behind in code/.git/config.
    const renamed = await app.inject({
      method: 'PUT',
      url: `/api/projects/${PROJECT_REATTACH}/remote`,
      payload: { url: BARE_REATTACH, branch: 'main', remoteName: 'upstream', autoPush: true },
    });
    expect(renamed.statusCode).toBe(200);
    const remotes = await simpleGit(paths.codeDir(PROJECT_REATTACH)).getRemotes(false);
    expect(remotes.map((r) => r.name)).toEqual(['upstream']);
    // Different remote name => a different publish target => stale outcome dropped.
    expect(renamed.json().remote.lastPush).toBeUndefined();

    const del = await app.inject({ method: 'DELETE', url: `/api/projects/${PROJECT_REATTACH}/remote` });
    expect(del.statusCode).toBe(204);
    expect((await simpleGit(paths.codeDir(PROJECT_REATTACH)).getRemotes(false)).length).toBe(0);
  });

  it('detach on a project with no configured remote leaves an unmanaged origin alone', async () => {
    // Something other than this app put an `origin` in code/ (a human running
    // `git remote add` inside the working tree, say). DELETE must be a no-op on it.
    await simpleGit(paths.codeDir(PROJECT_NO_REMOTE)).addRemote('origin', BARE_MAIN);

    const del = await app.inject({ method: 'DELETE', url: `/api/projects/${PROJECT_NO_REMOTE}/remote` });
    expect(del.statusCode).toBe(204);

    const remotes = await simpleGit(paths.codeDir(PROJECT_NO_REMOTE)).getRemotes(false);
    expect(remotes.map((r) => r.name)).toEqual(['origin']);
  });

  it('adopt 409s once code/ already has commits (adopt is empty-repo-only)', async () => {
    const res = await app.inject({ method: 'POST', url: `/api/projects/${PROJECT_ADOPT}/remote/adopt` });
    expect(res.statusCode).toBe(409);
  });
});
