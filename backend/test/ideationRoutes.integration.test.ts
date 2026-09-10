import fs from 'node:fs/promises';
import path from 'node:path';
import simpleGit from 'simple-git';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server.js';
import * as paths from '../src/projects/paths.js';
import { BugHuntAlreadyRunningError, registerBugHuntGenerator } from '../src/watcher/bugHuntGenerator.js';
import { registerSuggestionGenerator, type SuggestionGenerator } from '../src/watcher/suggestionGenerator.js';

// Route-level coverage for api/routes/ideation.ts's new bug-report/Bug-Hunt
// endpoints, driven through buildServer()/app.inject (see remoteRoutes.
// integration.test.ts / suggestions.integration.test.ts for the established
// pattern). The generator itself is unit/integration-tested in
// bugHunt.integration.test.ts; this file only exercises the route's own
// 503/202/409/404 branching, with a stub generator standing in.

const PROJECT_ID = 'test-ideation-routes-app';

// A real browser fetch() (frontend/src/api/client.ts) always sends
// `Content-Type: application/json` on a non-GET/HEAD call, and — since the
// fix for the empty-JSON-body bug — always pairs it with a body, defaulting
// to '{}' when the call site has none of its own. None of bug-hunt/scan/
// delete-entry read `request.body`, so an empty object is the exact shape
// worth asserting: it proves the route is reachable under the real client's
// request shape, not just under app.inject()'s header-less default (which
// takes a different, non-representative Fastify body-parsing path).
const BROWSER_LIKE_EMPTY_JSON = { headers: { 'content-type': 'application/json' }, payload: '{}' };

async function commitFileInCode(projectId: string, fileName: string, content: string, message: string): Promise<string> {
  const codeDir = paths.codeDir(projectId);
  await fs.writeFile(path.join(codeDir, fileName), content, 'utf8');
  const git = simpleGit(codeDir);
  await git.add(fileName);
  await git.commit(message);
  return (await git.revparse(['HEAD'])).trim();
}

describe('ideation routes: api/routes/ideation.ts bug-report / Bug Hunt endpoints', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
    app = await buildServer();
    const res = await app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { name: 'Test Ideation Routes App', description: 'fixture' },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().id).toBe(PROJECT_ID);
  });

  afterAll(async () => {
    await app.close();
    await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
  });

  afterEach(() => {
    // Every test that registers a generator must not leak it into the next one.
    registerBugHuntGenerator(undefined as any);
    registerSuggestionGenerator(undefined as unknown as SuggestionGenerator);
  });

  describe('POST /:id/ideation/bugs', () => {
    it('creates a kind:"bug", source:"human" entry from the fixed title/description/trigger shape', async () => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/projects/${PROJECT_ID}/ideation/bugs`,
        payload: {
          title: 'Export button does nothing on Safari',
          description: 'Clicking export does not trigger a download.',
          trigger: 'Click Export while on Safari 17.',
        },
      });
      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(body.kind).toBe('bug');
      expect(body.source).toBe('human');
      expect(body.status).toBe('pending');
      expect(body.body).toContain('Clicking export does not trigger a download.');
      expect(body.body).toContain('Click Export while on Safari 17.');
    });

    it('400s when a required field is missing', async () => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/projects/${PROJECT_ID}/ideation/bugs`,
        payload: { title: 'Missing fields' },
      });
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      expect(res.statusCode).toBeLessThan(500);
    });

    it('the created bug entry appears in GET /:id/ideation with kind:"bug"', async () => {
      const res = await app.inject({ method: 'GET', url: `/api/projects/${PROJECT_ID}/ideation` });
      expect(res.statusCode).toBe(200);
      const entries = res.json().entries as Array<{ kind: string; title: string }>;
      expect(entries.some((e) => e.kind === 'bug' && e.title === 'Export button does nothing on Safari')).toBe(
        true,
      );
    });
  });

  describe('POST /:id/ideation/bug-hunt', () => {
    it('503s when no Bug Hunt generator is registered', async () => {
      const res = await app.inject({ method: 'POST', url: `/api/projects/${PROJECT_ID}/ideation/bug-hunt` });
      expect(res.statusCode).toBe(503);
    });

    it('202s and starts the run in the background when a generator is registered', async () => {
      let started = false;
      let resolveRun!: () => void;
      const runPromise = new Promise<void>((resolve) => {
        resolveRun = resolve;
      });
      registerBugHuntGenerator({
        run: (_projectId: string) => {
          started = true;
          return runPromise;
        },
      });

      const res = await app.inject({ method: 'POST', url: `/api/projects/${PROJECT_ID}/ideation/bug-hunt` });
      expect(res.statusCode).toBe(202);
      expect(res.json()).toEqual({ started: true });
      expect(started).toBe(true);

      resolveRun();
    });

    it('409s when the generator reports a run already in progress for this project', async () => {
      registerBugHuntGenerator({
        run: (projectId: string) => {
          throw new BugHuntAlreadyRunningError(projectId);
        },
      });

      const res = await app.inject({ method: 'POST', url: `/api/projects/${PROJECT_ID}/ideation/bug-hunt` });
      expect(res.statusCode).toBe(409);
    });

    // Regression coverage for the bug fixed in frontend/src/api/client.ts:
    // startBugHunt() used to send `Content-Type: application/json` with no
    // body at all, which Fastify rejects at the body-parser layer before this
    // route (which reads only `request.params`, never `request.body`) ever
    // runs. The header-less app.inject() calls above never exercised that
    // path. This asserts the route is reachable under the real client's
    // current request shape (content-type header + a default '{}' body).
    it('202s under the browser client shape: content-type: application/json + an empty-object body', async () => {
      let started = false;
      let resolveRun!: () => void;
      const runPromise = new Promise<void>((resolve) => {
        resolveRun = resolve;
      });
      registerBugHuntGenerator({
        run: (_projectId: string) => {
          started = true;
          return runPromise;
        },
      });

      const res = await app.inject({
        method: 'POST',
        url: `/api/projects/${PROJECT_ID}/ideation/bug-hunt`,
        ...BROWSER_LIKE_EMPTY_JSON,
      });
      expect(res.statusCode).toBe(202);
      expect(res.json()).toEqual({ started: true });
      expect(started).toBe(true);

      resolveRun();
    });

    // THE literal original failure, pinned as a regression guard: a
    // content-type of application/json declared over a truly empty body (no
    // payload at all) is exactly the shape the old, unfixed client sent, and
    // Fastify 5 rejects it with FST_ERR_CTP_EMPTY_JSON_BODY before any route
    // handler runs. If the client's default-body behavior (buildFetchInit in
    // frontend/src/api/client.ts) is ever removed, this is what breaks again.
    it('400s FST_ERR_CTP_EMPTY_JSON_BODY when content-type is set but no body is sent at all (the original bug)', async () => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/projects/${PROJECT_ID}/ideation/bug-hunt`,
        headers: { 'content-type': 'application/json' },
        // No `payload` at all — this is the pre-fix client's exact shape.
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().message).toContain("Body cannot be empty when content-type is set to 'application/json'");
    });
  });

  describe('POST /:id/ideation/scan', () => {
    it('202s under the browser client shape: content-type: application/json + an empty-object body', async () => {
      await commitFileInCode(PROJECT_ID, 'scan-fixture.txt', 'content\n', 'chore: scan fixture commit');

      let called = false;
      registerSuggestionGenerator({
        run: async (_projectId: string) => {
          called = true;
          return { scanned: true, suggestions: 0 };
        },
      } as unknown as SuggestionGenerator);

      const res = await app.inject({
        method: 'POST',
        url: `/api/projects/${PROJECT_ID}/ideation/scan`,
        ...BROWSER_LIKE_EMPTY_JSON,
      });
      expect(res.statusCode).toBe(202);
      expect(res.json()).toMatchObject({ started: true });

      // The generator runs fire-and-forget in the background; give it a
      // bounded window to be invoked before asserting on it.
      await new Promise((r) => setTimeout(r, 50));
      expect(called).toBe(true);
    });
  });

  describe('GET /:id/ideation/bug-hunt/last', () => {
    it('404s when no Bug Hunt has ever run for this project', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `/api/projects/${PROJECT_ID}/ideation/bug-hunt/last`,
      });
      expect(res.statusCode).toBe(404);
    });

    it('returns the persisted outcome once one has run', async () => {
      await fs.mkdir(paths.watcherDir(PROJECT_ID), { recursive: true });
      await fs.writeFile(
        paths.lastBugHuntPath(PROJECT_ID),
        JSON.stringify({ at: '2026-09-07T00:00:00.000Z', headSha: 'deadbeef', bugsFound: 2 }),
        'utf8',
      );

      const res = await app.inject({
        method: 'GET',
        url: `/api/projects/${PROJECT_ID}/ideation/bug-hunt/last`,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ bugsFound: 2, headSha: 'deadbeef' });
    });

    // --- The two-file last-run record ---------------------------------------
    // A success writes watcher/last-bug-hunt.json; a failure writes the
    // separate watcher/last-bug-hunt-error.json, precisely so a failed hunt
    // cannot erase the last successful hunt's bugsFound. This route therefore
    // has to read BOTH and return whichever carries the later `at`.

    /** Both last-run files are per-test state here; clear them before each case. */
    async function resetLastRunFiles(): Promise<void> {
      await fs.mkdir(paths.watcherDir(PROJECT_ID), { recursive: true });
      await fs.rm(paths.lastBugHuntPath(PROJECT_ID), { force: true });
      await fs.rm(paths.lastBugHuntErrorPath(PROJECT_ID), { force: true });
    }

    async function writeSuccessRecord(record: unknown): Promise<void> {
      await fs.writeFile(paths.lastBugHuntPath(PROJECT_ID), JSON.stringify(record, null, 2), 'utf8');
    }

    async function writeErrorRecord(record: unknown): Promise<void> {
      await fs.writeFile(paths.lastBugHuntErrorPath(PROJECT_ID), JSON.stringify(record, null, 2), 'utf8');
    }

    function getLast() {
      return app.inject({ method: 'GET', url: `/api/projects/${PROJECT_ID}/ideation/bug-hunt/last` });
    }

    it('404s when neither the success nor the error record exists', async () => {
      await resetLastRunFiles();
      const res = await getLast();
      expect(res.statusCode).toBe(404);
    });

    it('returns a success record with an explicit ok: true', async () => {
      await resetLastRunFiles();
      await writeSuccessRecord({ ok: true, at: '2026-09-08T10:00:00.000Z', headSha: 'abc123', bugsFound: 3 });

      const res = await getLast();
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ ok: true, bugsFound: 3, headSha: 'abc123' });
      expect(res.json().error).toBeUndefined();
    });

    it('normalizes a legacy success record with no ok field to ok: true', async () => {
      await resetLastRunFiles();
      // Written before the `ok` field existed — it must not read as a failure.
      await writeSuccessRecord({ at: '2026-09-08T10:00:00.000Z', headSha: 'abc123', bugsFound: 1 });

      const res = await getLast();
      expect(res.statusCode).toBe(200);
      expect(res.json().ok).toBe(true);
      expect(res.json().bugsFound).toBe(1);
    });

    it('returns a failure record as a 200 with ok: false and the error text', async () => {
      await resetLastRunFiles();
      await writeErrorRecord({ ok: false, at: '2026-09-08T11:00:00.000Z', error: 'the model subprocess died' });

      const res = await getLast();
      // A failed hunt is a recorded outcome, not a missing one: 200, not 404.
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ ok: false, error: 'the model subprocess died' });
    });

    it('returns the error record when it is the more recent of the two', async () => {
      await resetLastRunFiles();
      await writeSuccessRecord({ ok: true, at: '2026-09-08T10:00:00.000Z', headSha: 'older', bugsFound: 4 });
      await writeErrorRecord({ ok: false, at: '2026-09-08T12:00:00.000Z', error: 'newer failure' });

      const res = await getLast();
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ ok: false, error: 'newer failure' });
      expect(res.json().bugsFound).toBeUndefined();
    });

    it('returns the success record when it is the more recent of the two', async () => {
      await resetLastRunFiles();
      await writeErrorRecord({ ok: false, at: '2026-09-08T10:00:00.000Z', error: 'older failure' });
      await writeSuccessRecord({ ok: true, at: '2026-09-08T12:00:00.000Z', headSha: 'newer', bugsFound: 5 });

      const res = await getLast();
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ ok: true, bugsFound: 5, headSha: 'newer' });
      expect(res.json().error).toBeUndefined();
    });

    it('ignores a corrupt file rather than 500ing, and still returns the other record', async () => {
      await resetLastRunFiles();
      await fs.writeFile(paths.lastBugHuntPath(PROJECT_ID), '{not json at all', 'utf8');
      await writeErrorRecord({ ok: false, at: '2026-09-08T09:00:00.000Z', error: 'readable failure' });

      const res = await getLast();
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ ok: false, error: 'readable failure' });
    });

  });

  // Regression coverage for the `archived` status transition, which has
  // existed in schemas.ts/ideationStore.ts/this route since it was
  // introduced but never had a dedicated test. Also guards the pre-existing
  // `consumed` behavior (PUT/DELETE both 409) so a future change can't
  // accidentally widen the check to also allow `archived`.
  describe('PUT/DELETE /:id/ideation/:entryId: archived status transition', () => {
    it('PUT {status:"archived"} archives a pending entry, PUT {status:"pending"} restores it, and DELETE then succeeds', async () => {
      const created = await app.inject({
        method: 'POST',
        url: `/api/projects/${PROJECT_ID}/ideation`,
        payload: { title: 'Archive this entry via the route', body: 'Body text for the archive-cycle test.' },
      });
      expect(created.statusCode).toBe(201);
      const entryId = created.json().id as string;

      const archiveRes = await app.inject({
        method: 'PUT',
        url: `/api/projects/${PROJECT_ID}/ideation/${entryId}`,
        payload: { status: 'archived' },
      });
      expect(archiveRes.statusCode).toBe(200);
      expect(archiveRes.json().status).toBe('archived');

      const restoreRes = await app.inject({
        method: 'PUT',
        url: `/api/projects/${PROJECT_ID}/ideation/${entryId}`,
        payload: { status: 'pending' },
      });
      expect(restoreRes.statusCode).toBe(200);
      expect(restoreRes.json().status).toBe('pending');

      const archiveAgainRes = await app.inject({
        method: 'PUT',
        url: `/api/projects/${PROJECT_ID}/ideation/${entryId}`,
        payload: { status: 'archived' },
      });
      expect(archiveAgainRes.statusCode).toBe(200);
      expect(archiveAgainRes.json().status).toBe('archived');

      const deleteRes = await app.inject({
        method: 'DELETE',
        url: `/api/projects/${PROJECT_ID}/ideation/${entryId}`,
      });
      expect(deleteRes.statusCode).toBe(204);
    });

    // Regression coverage: deleteIdeationEntry() only reads request.params,
    // but the old client shape (content-type declared, no body) still 400'd
    // at Fastify's body parser before this route ever ran. DELETE with the
    // real browser client's current shape must reach the handler and 204.
    it('204s under the browser client shape: content-type: application/json + an empty-object body', async () => {
      const created = await app.inject({
        method: 'POST',
        url: `/api/projects/${PROJECT_ID}/ideation`,
        payload: { title: 'Delete via the browser client shape', body: 'Body text for the shape test.' },
      });
      expect(created.statusCode).toBe(201);
      const entryId = created.json().id as string;

      const deleteRes = await app.inject({
        method: 'DELETE',
        url: `/api/projects/${PROJECT_ID}/ideation/${entryId}`,
        ...BROWSER_LIKE_EMPTY_JSON,
      });
      expect(deleteRes.statusCode).toBe(204);
    });

    it('PUT and DELETE still 409 against a consumed entry', async () => {
      const created = await app.inject({
        method: 'POST',
        url: `/api/projects/${PROJECT_ID}/ideation`,
        payload: { title: 'Consume this entry via startLoop', body: 'Body text for the consumed-entry test.' },
      });
      expect(created.statusCode).toBe(201);
      const entryId = created.json().id as string;

      const startedLoop = await app.inject({
        method: 'POST',
        url: `/api/projects/${PROJECT_ID}/loops`,
        payload: { ideationEntryId: entryId },
      });
      expect(startedLoop.statusCode).toBe(201);

      const putRes = await app.inject({
        method: 'PUT',
        url: `/api/projects/${PROJECT_ID}/ideation/${entryId}`,
        payload: { status: 'archived' },
      });
      expect(putRes.statusCode).toBe(409);

      const deleteRes = await app.inject({
        method: 'DELETE',
        url: `/api/projects/${PROJECT_ID}/ideation/${entryId}`,
      });
      expect(deleteRes.statusCode).toBe(409);
    });
  });
});
