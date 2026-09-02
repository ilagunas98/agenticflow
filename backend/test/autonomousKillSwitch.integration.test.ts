import fs from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// AUTONOMOUS_MODE_ENABLED is read once by config.ts at import time, so it has
// to be set before anything that (transitively) imports config.ts loads —
// same pattern as updateRoutes.integration.test.ts's dynamic-import dance.
process.env.AUTONOMOUS_MODE_ENABLED = 'false';

const { buildServer } = await import('../src/api/server.js');
const { configureAutoAdvance, loadState } = await import('../src/orchestrator/orchestrator.js');
const paths = await import('../src/projects/paths.js');

/**
 * Regression test for a real Bug Fix stage finding: `scheduleAutoAdvance`'s
 * "an autonomous loop chains through AUTO_ADVANCE=false" bypass originally
 * checked only `isAutonomousMode`, not `config.autonomousModeEnabled` — every
 * other autonomous-mode call site checked the kill switch, this one didn't.
 * With the switch off, a loop *can* still be marked autonomous
 * (`setAutonomousMode`/`startLoop` never gate on the switch, by design), but
 * per CLAUDE.md "nothing fires" — including this bypass. Without the fix, a
 * server with AUTONOMOUS_MODE_ENABLED=false and AUTO_ADVANCE=false would still
 * auto-start Planning the instant an autonomous loop was created, silently
 * ignoring the kill switch.
 */
describe('Autonomous Mode: AUTONOMOUS_MODE_ENABLED kill switch covers the scheduleAutoAdvance bypass', () => {
  const PROJECT_ID = 'test-autonomous-kill-switch';
  let app: FastifyInstance;

  beforeAll(async () => {
    await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
    configureAutoAdvance({ enabled: false, maxConcurrent: 2 });
    app = await buildServer();
    await app.ready();
    const res = await app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { name: PROJECT_ID, description: 'Kill-switch regression fixture.' },
    });
    expect(res.statusCode).toBe(201);
  });

  afterAll(async () => {
    configureAutoAdvance({ enabled: false, maxConcurrent: 1 });
    await app.close();
    await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
    delete process.env.AUTONOMOUS_MODE_ENABLED;
  });

  it('does not auto-start Planning for an autonomous loop when the kill switch is off and AUTO_ADVANCE is off', async () => {
    const created = await app.inject({
      method: 'POST',
      url: `/api/projects/${PROJECT_ID}/loops`,
      payload: { title: 'Should stay manual', ideaMarkdown: 'Kill switch is off.', autonomous: true },
    });
    expect(created.statusCode).toBe(201);

    // Give the fire-and-forget scheduleAutoAdvance IIFE a moment to have run
    // (and, if the bug were present, to have started the stage) before
    // asserting it did not.
    await new Promise((r) => setTimeout(r, 150));

    const state = await loadState(PROJECT_ID);
    expect(state?.currentStage).toBe('PLANNING');
    expect(state?.currentStatus).toBe('pending');

    // The loop is still legitimately marked autonomous on disk — the switch
    // only kills the automatic behavior, not the flag itself.
    const autonomousPath = paths.loopAutonomousPath(PROJECT_ID, state!.currentLoopId!);
    const raw = JSON.parse(await fs.readFile(autonomousPath, 'utf8'));
    expect(raw.enabled).toBe(true);
  });
});
