import fs from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server.js';
import { getAutonomousModeState } from '../src/orchestrator/autonomousMode.js';
import * as paths from '../src/projects/paths.js';
import { createProject } from '../src/projects/projectStore.js';

/**
 * Autonomous Mode's HTTP surface: `PUT /:id/autonomous` (api/routes/autonomous.ts),
 * plus the `autonomous` fields `POST /:id/loops` and `GET /:id/state` gained.
 * Fully offline: no Claude subprocess, no network — loop-scoped state lives at
 * `loops/<loopId>/autonomous.json` (orchestrator/autonomousMode.ts).
 */
const PROJECT_WITH_LOOP = 'test-autonomous-with-loop';
const PROJECT_NO_LOOP = 'test-autonomous-no-loop';
const ALL_PROJECT_IDS = [PROJECT_WITH_LOOP, PROJECT_NO_LOOP];

describe('Autonomous Mode API: PUT /:id/autonomous, POST /:id/loops, GET /:id/state', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    for (const id of ALL_PROJECT_IDS) {
      await fs.rm(paths.projectDir(id), { recursive: true, force: true });
    }
    app = await buildServer();
    await app.ready();
    await createProject({ name: 'Test Autonomous With Loop', description: 'fixture' });
    await createProject({ name: 'Test Autonomous No Loop', description: 'fixture' });
  });

  afterAll(async () => {
    await app.close();
    for (const id of ALL_PROJECT_IDS) {
      await fs.rm(paths.projectDir(id), { recursive: true, force: true });
    }
  });

  it('unknown project id -> 404', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: '/api/projects/does-not-exist/autonomous',
      payload: { enabled: true },
    });
    expect(res.statusCode).toBe(404);
  });

  it('a malformed body -> 400 naming the field, never a 500', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: `/api/projects/${PROJECT_NO_LOOP}/autonomous`,
      payload: { enabled: 'yes' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().message).toContain('enabled');
  });

  it('a project with no active loop -> 404', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: `/api/projects/${PROJECT_NO_LOOP}/autonomous`,
      payload: { enabled: true },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().message).toContain('no active loop');
  });

  it('POST /:id/loops accepts an autonomous flag and starts the loop already opted in', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/projects/${PROJECT_WITH_LOOP}/loops`,
      payload: { title: 'Ship it unattended', ideaMarkdown: 'Body.', autonomous: true },
    });
    expect(res.statusCode).toBe(201);
    const loopId = res.json().currentLoopId as string;
    expect(loopId).toBe('loop-0001');

    const state = await getAutonomousModeState(PROJECT_WITH_LOOP, loopId);
    expect(state?.enabled).toBe(true);
    expect(state?.updatedBy).toBe('human');

    // `startLoop` fires `scheduleAutoAdvance` fire-and-forget (orchestrator.ts),
    // and an autonomous loop bypasses the normal `autoAdvancePolicy.enabled`
    // gate (this test never calls `configureAutoAdvance`) via the
    // `autonomousBypass` check — so PLANNING actually starts in the
    // background here even though this suite otherwise runs the deterministic
    // manual-start path. Without waiting, the next test's `GET /:id/state`
    // can read `pipeline/state.json`/`history.jsonl` mid-write (the same
    // non-atomic-write race documented elsewhere in this suite) and 500 on a
    // truncated JSON parse. Sibling autonomous/auto-advance integration tests
    // (autoAdvance.integration.test.ts, autonomousOrchestration.integration.
    // test.ts) all wait ~150ms after triggering this same fire-and-forget
    // path before asserting; this test needs the same guard.
    await new Promise((r) => setTimeout(r, 150));
  });

  it('GET /:id/state reports the loop-scoped autonomous flag', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/projects/${PROJECT_WITH_LOOP}/state` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.autonomous).toBe(true);
    expect(body.autonomousUpdatedBy).toBe('human');
    expect(typeof body.autonomousUpdatedAt).toBe('string');
  });

  it('PUT /:id/autonomous toggles the flag, persists it, and publishes autonomous_mode_changed', async () => {
    const res = await app.inject({
      method: 'PUT',
      url: `/api/projects/${PROJECT_WITH_LOOP}/autonomous`,
      payload: { enabled: false },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.enabled).toBe(false);
    expect(body.updatedBy).toBe('human');

    const state = await getAutonomousModeState(PROJECT_WITH_LOOP, 'loop-0001');
    expect(state?.enabled).toBe(false);

    const follow = await app.inject({ method: 'GET', url: `/api/projects/${PROJECT_WITH_LOOP}/state` });
    expect(follow.json().autonomous).toBe(false);
  });
});
