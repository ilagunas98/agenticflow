import fs from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server.js';
import * as paths from '../src/projects/paths.js';
import { BugHuntAlreadyRunningError, registerBugHuntGenerator } from '../src/watcher/bugHuntGenerator.js';

// Route-level coverage for api/routes/ideation.ts's new bug-report/Bug-Hunt
// endpoints, driven through buildServer()/app.inject (see remoteRoutes.
// integration.test.ts / suggestions.integration.test.ts for the established
// pattern). The generator itself is unit/integration-tested in
// bugHunt.integration.test.ts; this file only exercises the route's own
// 503/202/409/404 branching, with a stub generator standing in.

const PROJECT_ID = 'test-ideation-routes-app';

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
