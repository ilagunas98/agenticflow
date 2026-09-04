import fs from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server.js';
import { listIdeationEntries } from '../src/projects/ideationStore.js';
import * as paths from '../src/projects/paths.js';

const PROJECT_ID = 'test-loop-idea-route';

/**
 * Covers `GET /:id/loops/:loopId/idea` — the read-only route that exposes a
 * loop's immutable idea snapshot (id/title/source) so the frontend can show a
 * feature name instead of just a raw loopId. loopLifecycle.integration.test.ts
 * already covers the snapshot's *content* (startLoop writing it) and
 * finalizeLoop consuming it into loop.json; this file is scoped to the route
 * itself, including the 404 a loop with no snapshot must return.
 */
describe('GET /:id/loops/:loopId/idea', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
    app = await buildServer();
    await app.ready();

    const res = await app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { name: 'Test Loop Idea Route', description: 'Idea-route fixture.' },
    });
    expect(res.statusCode).toBe(201);
  });

  afterAll(async () => {
    await app.close();
    await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
  });

  it('returns the idea snapshot for a loop that has one', async () => {
    const created = await app.inject({
      method: 'POST',
      url: `/api/projects/${PROJECT_ID}/ideation`,
      payload: { title: 'Show the feature name everywhere', body: 'Loops should show what they were built from.' },
    });
    expect(created.statusCode).toBe(201);
    const entryId = created.json().id as string;

    const entries = await listIdeationEntries(PROJECT_ID);
    expect(entries.find((e) => e.id === entryId)?.status).toBe('pending');

    const started = await app.inject({
      method: 'POST',
      url: `/api/projects/${PROJECT_ID}/loops`,
      payload: { ideationEntryId: entryId },
    });
    expect(started.statusCode).toBe(201);
    expect(started.json().currentLoopId).toBe('loop-0001');

    const res = await app.inject({
      method: 'GET',
      url: `/api/projects/${PROJECT_ID}/loops/loop-0001/idea`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      ideaId: entryId,
      title: 'Show the feature name everywhere',
      source: 'human',
    });
  });

  it('returns 404 with an error body for a loop with no idea snapshot', async () => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/projects/${PROJECT_ID}/loops/loop-9999/idea`,
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error).toBeTruthy();
  });
});
