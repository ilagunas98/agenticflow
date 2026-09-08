import fs from 'node:fs/promises';
import type { ModelInfo } from '@anthropic-ai/claude-agent-sdk';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server.js';
import { invalidateModelCatalogCache, registerModelProbe } from '../src/claude/modelCatalog.js';
import type { ModelProbe } from '../src/claude/modelProbe.js';
import { loadState } from '../src/orchestrator/orchestrator.js';
import { readHistory } from '../src/orchestrator/pipelineStore.js';
import { createIdeationEntry, listIdeationEntries } from '../src/projects/ideationStore.js';
import * as paths from '../src/projects/paths.js';

/**
 * Loop-start half of idea-0046's model validation (plan Part A4 / test 3), plus
 * the always-200 `GET /api/app/models` route (Part C1 / test 4).
 *
 * `startLoop` runs the *availability* check only — there is no model.json yet
 * for a loop that hasn't started, so there is nothing structural to validate.
 * The check sits immediately after `ensureCodeLevelWithRemote` and before the
 * ideation entry is fetched or created, which is what makes a refusal a clean
 * no-op; the invariant block below is modeled on the equivalent assertions in
 * preLoopSync.integration.test.ts and is the thing most likely to rot under
 * later edits to startLoop.
 *
 * No real `ModelProbe` is ever registered here — the fake answers directly, so
 * nothing in this file spawns a CLI subprocess.
 */

const ROWS: ModelInfo[] = [
  { value: 'sonnet', resolvedModel: 'claude-sonnet-5', displayName: 'Sonnet', description: 'Sonnet' },
] as unknown as ModelInfo[];

/** Install a fake catalog. Mirrors modelValidation.integration.test.ts's helper. */
function useFakeCatalog(rows: ModelInfo[]): void {
  registerModelProbe({ probe: async () => rows } as unknown as ModelProbe);
  invalidateModelCatalogCache();
}

/** Reset the DI slot — there is no unregisterModelProbe (no register* seam has one). */
function clearCatalog(): void {
  registerModelProbe(undefined as unknown as ModelProbe);
  invalidateModelCatalogCache();
}

describe('startLoop refuses a model this session does not offer', () => {
  const PROJECT_ID = 'test-loop-model-startloop-app';
  let app: FastifyInstance;

  beforeAll(async () => {
    await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
    app = await buildServer();
    await app.ready();
    const res = await app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { name: PROJECT_ID, description: 'Loop-start model validation.', techStack: 'TypeScript' },
    });
    expect(res.statusCode).toBe(201);
  });

  afterAll(async () => {
    clearCatalog();
    await app.close();
    await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
  });

  afterEach(() => {
    clearCatalog();
  });

  it('409s on an unavailable model and leaves every piece of pipeline state untouched', async () => {
    useFakeCatalog(ROWS);

    const entry = await createIdeationEntry(PROJECT_ID, {
      title: 'Model that is not on offer',
      body: 'Do the thing, on opus.',
    });
    const historyBefore = await readHistory(PROJECT_ID);

    const res = await app.inject({
      method: 'POST',
      url: `/api/projects/${PROJECT_ID}/loops`,
      payload: { ideationEntryId: entry.id, model: 'opus' },
    });

    expect(res.statusCode).toBe(409);
    // The message names the rejected model, the alternatives, and the remedy.
    expect(res.json().message).toContain("'opus'");
    expect(res.json().message).toContain('sonnet');

    // The point of the case: the check runs before anything is mutated, so a
    // refusal has to be a clean no-op — the entry is still promotable.
    const entries = await listIdeationEntries(PROJECT_ID);
    expect(entries.find((e) => e.id === entry.id)?.status).toBe('pending');
    expect(await readHistory(PROJECT_ID)).toHaveLength(historyBefore.length);
    expect(await loadState(PROJECT_ID)).toBeNull();
    await expect(fs.readdir(paths.loopsDir(PROJECT_ID))).resolves.toEqual([]);
  });

  it('starts normally when the catalog lists the requested model', async () => {
    useFakeCatalog(ROWS);

    const entry = await createIdeationEntry(PROJECT_ID, {
      title: 'Model that is on offer',
      body: 'Do the thing, on sonnet.',
    });

    const res = await app.inject({
      method: 'POST',
      url: `/api/projects/${PROJECT_ID}/loops`,
      payload: { ideationEntryId: entry.id, model: 'sonnet' },
    });

    expect(res.statusCode).toBe(201);
    expect(res.json().currentStage).toBe('PLANNING');

    const state = await loadState(PROJECT_ID);
    expect(state?.currentLoopId).toBeTruthy();
  });
});

describe('startLoop fails open when the catalog is unavailable', () => {
  const PROJECT_ID = 'test-loop-model-startloop-failopen-app';
  let app: FastifyInstance;

  beforeAll(async () => {
    await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
    clearCatalog();
    app = await buildServer();
    await app.ready();
    const res = await app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { name: PROJECT_ID, description: 'Fail-open loop start.', techStack: 'TypeScript' },
    });
    expect(res.statusCode).toBe(201);
  });

  afterAll(async () => {
    await app.close();
    await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
  });

  it('starts a loop on any valid alias when no probe is registered', async () => {
    // The regression guard for CLAUDE.md's standing rule: pipeline behaviour is
    // never gated on a probe. With no probe (every test, dev:stub, seed script,
    // MODEL_CATALOG_ENABLED=false) an explicit model must start exactly as it
    // did before this feature existed.
    const entry = await createIdeationEntry(PROJECT_ID, {
      title: 'Fail-open idea',
      body: 'Do the thing, on opus, with no catalog to consult.',
    });

    const res = await app.inject({
      method: 'POST',
      url: `/api/projects/${PROJECT_ID}/loops`,
      payload: { ideationEntryId: entry.id, model: 'opus' },
    });

    expect(res.statusCode).toBe(201);
    expect(res.json().currentStage).toBe('PLANNING');
  });
});

describe('GET /api/app/models', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    clearCatalog();
    app = await buildServer();
    await app.ready();
  });

  afterAll(async () => {
    clearCatalog();
    await app.close();
  });

  it('is always 200 and reads as a normal "nothing to show" with no probe registered', async () => {
    // Same contract as GET /api/app/usage: every open tab polls it, so an
    // unconfigured or API-key-authed server must never surface an error here.
    const res = await app.inject({ method: 'GET', url: '/api/app/models' });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.available).toBe(false);
    expect(body.models).toEqual([]);
    expect(typeof body.checkedAt).toBe('string');
  });

  it('reports the catalog rows once a probe answers', async () => {
    useFakeCatalog(ROWS);

    const res = await app.inject({ method: 'GET', url: '/api/app/models' });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.available).toBe(true);
    expect(body.models.map((m: { value: string }) => m.value)).toEqual(['sonnet']);
  });
});
