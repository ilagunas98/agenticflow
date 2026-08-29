import fs from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server.js';
import { config } from '../src/config.js';
import { pruneProjectArtifacts, planRetention, resolveKeepLoops } from '../src/orchestrator/retention.js';
import * as paths from '../src/projects/paths.js';
import { createProject } from '../src/projects/projectStore.js';

/**
 * Loop-count-based artifact retention (orchestrator/retention.ts). Fully
 * offline: no Claude subprocess, no network. Follows the project-id-per-file
 * isolation convention (see testHelpers.ts / other integration tests) so this
 * file can run in parallel with the rest of the suite.
 */
const PROJECT_UNIT = 'test-retention-unit';
const PROJECT_ROUTES = 'test-retention-routes';
const ALL_PROJECT_IDS = [PROJECT_UNIT, PROJECT_ROUTES];

async function seedLoopDirs(projectId: string, count: number): Promise<void> {
  for (let n = 1; n <= count; n++) {
    const loopId = `loop-${String(n).padStart(4, '0')}`;
    const dir = paths.loopDir(projectId, loopId);
    await fs.mkdir(path.join(dir, 'plan'), { recursive: true });
    await fs.writeFile(path.join(dir, 'idea.md'), `idea for ${loopId}\n`, 'utf8');
    await fs.writeFile(path.join(dir, 'plan', 'plan.md'), `plan for ${loopId}\n`.repeat(10), 'utf8');
  }
}

async function seedSessionIndex(projectId: string, loopCount: number): Promise<void> {
  const index: Record<string, unknown> = {};
  for (let n = 1; n <= loopCount; n++) {
    const loopId = `loop-${String(n).padStart(4, '0')}`;
    index[`${loopId}:PLANNING`] = { sdkSessionId: `sid-${n}-planning`, cwd: '/tmp', updatedAt: new Date().toISOString() };
    index[`${loopId}:BUGFIX`] = { sdkSessionId: `sid-${n}-bugfix`, cwd: '/tmp', updatedAt: new Date().toISOString() };
  }
  await fs.mkdir(paths.claudeSessionsDir(projectId), { recursive: true });
  await fs.writeFile(paths.sessionIndexPath(projectId), JSON.stringify(index, null, 2), 'utf8');
}

describe('Artifact retention: orchestrator/retention.ts', () => {
  beforeAll(async () => {
    for (const id of ALL_PROJECT_IDS) {
      await fs.rm(paths.projectDir(id), { recursive: true, force: true });
    }
  });

  afterAll(async () => {
    for (const id of ALL_PROJECT_IDS) {
      await fs.rm(paths.projectDir(id), { recursive: true, force: true });
    }
  });

  it('resolveKeepLoops clamps to a floor of 2 regardless of override', () => {
    expect(resolveKeepLoops(0)).toBe(2);
    expect(resolveKeepLoops(1)).toBe(2);
    expect(resolveKeepLoops(5)).toBe(5);
    expect(resolveKeepLoops(undefined)).toBe(config.retentionKeepLoops);
  });

  it('planRetention keeps the N highest-numbered loops and never writes anything', async () => {
    await createProject({ name: 'Test Retention Unit', description: 'fixture' });
    await seedLoopDirs(PROJECT_UNIT, 5);
    await seedSessionIndex(PROJECT_UNIT, 5);

    const plan = await planRetention(PROJECT_UNIT, { keepLoops: 3 });
    expect(plan.keepLoops).toBe(3);
    expect(plan.keptLoopIds).toEqual(['loop-0005', 'loop-0004', 'loop-0003']);
    expect(plan.pruneLoopIds).toEqual(['loop-0002', 'loop-0001']);
    expect(plan.sessionKeysToPrune.sort()).toEqual(
      ['loop-0001:PLANNING', 'loop-0001:BUGFIX', 'loop-0002:PLANNING', 'loop-0002:BUGFIX'].sort(),
    );
    expect(plan.estimatedBytes).toBeGreaterThan(0);

    // Read-only: every candidate directory and the session index are untouched.
    for (const loopId of ['loop-0001', 'loop-0002', 'loop-0003', 'loop-0004', 'loop-0005']) {
      await expect(fs.access(paths.loopDir(PROJECT_UNIT, loopId))).resolves.toBeUndefined();
    }
    const index = JSON.parse(await fs.readFile(paths.sessionIndexPath(PROJECT_UNIT), 'utf8'));
    expect(Object.keys(index)).toHaveLength(10);
  });

  it('a keepLoops override of 0/1 is clamped to 2, protecting the two most recent loops', async () => {
    const plan = await planRetention(PROJECT_UNIT, { keepLoops: 0 });
    expect(plan.keepLoops).toBe(2);
    expect(plan.keptLoopIds).toEqual(['loop-0005', 'loop-0004']);
    expect(plan.pruneLoopIds).toEqual(['loop-0003', 'loop-0002', 'loop-0001']);
  });

  it('fewer loops than the window is a no-op: nothing to prune', async () => {
    const plan = await planRetention(PROJECT_UNIT, { keepLoops: 20 });
    expect(plan.pruneLoopIds).toEqual([]);
    expect(plan.sessionKeysToPrune).toEqual([]);
    expect(plan.estimatedBytes).toBe(0);
  });

  it('pruneProjectArtifacts removes only the pruned loop directories and matching session keys, and records the outcome', async () => {
    const result = await pruneProjectArtifacts(PROJECT_UNIT, 'manual', { keepLoops: 3 });

    expect(result.ok).toBe(true);
    expect(result.trigger).toBe('manual');
    expect(result.keepLoops).toBe(3);
    expect(result.prunedLoopIds).toEqual(['loop-0002', 'loop-0001']);
    expect(result.removedSessionKeys.sort()).toEqual(
      ['loop-0001:PLANNING', 'loop-0001:BUGFIX', 'loop-0002:PLANNING', 'loop-0002:BUGFIX'].sort(),
    );
    expect(result.bytesFreed).toBeGreaterThan(0);

    await expect(fs.access(paths.loopDir(PROJECT_UNIT, 'loop-0001'))).rejects.toThrow();
    await expect(fs.access(paths.loopDir(PROJECT_UNIT, 'loop-0002'))).rejects.toThrow();
    // Kept loops survive untouched.
    for (const loopId of ['loop-0003', 'loop-0004', 'loop-0005']) {
      await expect(fs.access(paths.loopDir(PROJECT_UNIT, loopId))).resolves.toBeUndefined();
    }

    const index = JSON.parse(await fs.readFile(paths.sessionIndexPath(PROJECT_UNIT), 'utf8'));
    expect(Object.keys(index).sort()).toEqual(
      ['loop-0003:PLANNING', 'loop-0003:BUGFIX', 'loop-0004:PLANNING', 'loop-0004:BUGFIX', 'loop-0005:PLANNING', 'loop-0005:BUGFIX'].sort(),
    );

    const log = JSON.parse(await fs.readFile(paths.retentionLogPath(PROJECT_UNIT), 'utf8'));
    expect(log.ok).toBe(true);
    expect(log.prunedLoopIds).toEqual(['loop-0002', 'loop-0001']);
  });

  it('history.jsonl and pipeline/state.json are untouched by a prune', async () => {
    await fs.writeFile(paths.historyJsonlPath(PROJECT_UNIT), '{"marker":"unchanged"}\n', 'utf8');
    await fs.mkdir(paths.pipelineDir(PROJECT_UNIT), { recursive: true });
    await fs.writeFile(paths.stateJsonPath(PROJECT_UNIT), '{"marker":"unchanged"}', 'utf8');

    await pruneProjectArtifacts(PROJECT_UNIT, 'manual', { keepLoops: 2 });

    expect(await fs.readFile(paths.historyJsonlPath(PROJECT_UNIT), 'utf8')).toBe('{"marker":"unchanged"}\n');
    expect(await fs.readFile(paths.stateJsonPath(PROJECT_UNIT), 'utf8')).toBe('{"marker":"unchanged"}');
  });
});

describe('Artifact retention API routes: /api/projects/:id/retention', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    await fs.rm(paths.projectDir(PROJECT_ROUTES), { recursive: true, force: true });
    app = await buildServer();
    await app.ready();
    await createProject({ name: 'Test Retention Routes', description: 'fixture' });
    await seedLoopDirs(PROJECT_ROUTES, 4);
  });

  afterAll(async () => {
    await app.close();
    await fs.rm(paths.projectDir(PROJECT_ROUTES), { recursive: true, force: true });
  });

  it('GET .../retention is read-only and previews the configured window', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/projects/${PROJECT_ROUTES}/retention` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.enabled).toBe(config.retentionEnabled);
    expect(body.plan.pruneLoopIds).toEqual([]); // 4 loops, default keep window (20) — nothing to prune
    expect(body.lastPrune).toBeUndefined();

    // Calling it again changes nothing on disk.
    for (const loopId of ['loop-0001', 'loop-0002', 'loop-0003', 'loop-0004']) {
      await expect(fs.access(paths.loopDir(PROJECT_ROUTES, loopId))).resolves.toBeUndefined();
    }
  });

  it('GET .../retention?keepLoops=N previews a different window without pruning', async () => {
    const res = await app.inject({ method: 'GET', url: `/api/projects/${PROJECT_ROUTES}/retention?keepLoops=2` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.keepLoops).toBe(2);
    expect(body.plan.pruneLoopIds).toEqual(['loop-0002', 'loop-0001']);
    // Still just a preview.
    await expect(fs.access(paths.loopDir(PROJECT_ROUTES, 'loop-0001'))).resolves.toBeUndefined();
  });

  it('POST .../retention/prune actually removes directories and returns the prune result', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/projects/${PROJECT_ROUTES}/retention/prune`,
      payload: { keepLoops: 2 },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(true);
    expect(body.trigger).toBe('manual');
    expect(body.prunedLoopIds).toEqual(['loop-0002', 'loop-0001']);

    await expect(fs.access(paths.loopDir(PROJECT_ROUTES, 'loop-0001'))).rejects.toThrow();
    await expect(fs.access(paths.loopDir(PROJECT_ROUTES, 'loop-0002'))).rejects.toThrow();
    await expect(fs.access(paths.loopDir(PROJECT_ROUTES, 'loop-0003'))).resolves.toBeUndefined();

    const follow = await app.inject({ method: 'GET', url: `/api/projects/${PROJECT_ROUTES}/retention` });
    expect(follow.json().lastPrune.ok).toBe(true);
  });

  it('unknown project id -> 404', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/projects/does-not-exist/retention' });
    expect(res.statusCode).toBe(404);
  });
});
