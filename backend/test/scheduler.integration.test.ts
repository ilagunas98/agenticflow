import fs from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server.js';
import { ClaudeClient, type QueryFn } from '../src/claude/client.js';
import {
  configureAutoAdvance,
  loadState,
  OrchestratorError,
  registerStageHandler,
  startStage,
} from '../src/orchestrator/orchestrator.js';
import {
  cancelScheduledTask,
  createScheduledTask,
  getScheduledTask,
  isDue,
  readScheduleLastRun,
  tickSchedulerOnce,
} from '../src/orchestrator/scheduler.js';
import { PlanningStageHandler } from '../src/orchestrator/stages/planning.js';
import * as paths from '../src/projects/paths.js';
import { createProject } from '../src/projects/projectStore.js';
import type { PipelineState, ScheduledTask } from '../src/projects/schemas.js';
import { writeFrontmatterDoc } from '../src/utils/markdown.js';

/**
 * Task Scheduler (orchestrator/scheduler.ts): defers the *start* of the next
 * Claude stage (via a review decision, a loop start, or a standalone
 * schedule) to a later point instead of firing immediately. Fully offline —
 * no Claude subprocess, no real timers: `tickSchedulerOnce` is called
 * explicitly and deterministically, exactly like `pruneProjectArtifacts` vs.
 * `triggerRetentionPrune`.
 */

const PROJECT_UNIT = 'test-scheduler-unit';
const PROJECT_INTEGRATION = 'test-scheduler-integration';
const PROJECT_ROUTES = 'test-scheduler-routes';
const ALL_PROJECT_IDS = [PROJECT_UNIT, PROJECT_INTEGRATION, PROJECT_ROUTES];

function fakeState(overrides: Partial<PipelineState> = {}): PipelineState {
  return {
    projectId: PROJECT_UNIT,
    currentLoopId: 'loop-0001',
    currentStage: 'PLANNING',
    currentStatus: 'pending',
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

describe('Task Scheduler: orchestrator/scheduler.ts', () => {
  beforeAll(async () => {
    for (const id of ALL_PROJECT_IDS) {
      await fs.rm(paths.projectDir(id), { recursive: true, force: true });
    }
    // A real project.json (not just the bare `schedule/` dir the unit tests
    // below write into) so `tickSchedulerOnce`'s `listProjects()` scan of
    // PROJECT_UNIT doesn't log a spurious "unreadable project directory"
    // warning on every tick exercised elsewhere in this file.
    await createProject({ name: 'Test Scheduler Unit', description: 'fixture' });
  });

  afterAll(async () => {
    for (const id of ALL_PROJECT_IDS) {
      await fs.rm(paths.projectDir(id), { recursive: true, force: true });
    }
  });

  describe('isDue — the fail-open guarantee', () => {
    it('an "at" trigger is due only once now has reached runAt', async () => {
      const task: ScheduledTask = {
        id: 't1',
        loopId: 'loop-0001',
        stage: 'PLANNING',
        trigger: { type: 'at', runAt: '2026-01-01T00:00:00.000Z' },
        createdAt: '2025-12-31T00:00:00.000Z',
      };
      expect(await isDue(task, new Date('2025-12-31T23:59:59.000Z'))).toBe(false);
      expect(await isDue(task, new Date('2026-01-01T00:00:00.000Z'))).toBe(true);
      expect(await isDue(task, new Date('2026-01-02T00:00:00.000Z'))).toBe(true);
    });

    it('a reset trigger with no usage probe registered stays not-due until fallbackAt, then fires unconditionally', async () => {
      const createdAt = new Date('2026-01-01T00:00:00.000Z');
      const task = await createScheduledTask(
        PROJECT_UNIT,
        fakeState({ currentStage: 'PLANNING', currentStatus: 'pending' }),
        { type: 'next_5h_reset' },
        {},
        createdAt,
      );
      expect(task.fallbackAt).toBeDefined();
      // No probe is registered in this test suite (registerUsageProbe is only
      // ever called from index.ts), so getPlanUsage() always reports
      // unavailable — isDue must fall through to "not yet due" right up until
      // the fallback deadline, then fire unconditionally.
      const justBeforeFallback = new Date(new Date(task.fallbackAt!).getTime() - 1000);
      expect(await isDue(task, justBeforeFallback)).toBe(false);
      expect(await isDue(task, new Date(task.fallbackAt!))).toBe(true);
    });

    it('an "at" trigger never gets a fallbackAt — runAt is already authoritative', async () => {
      const task = await createScheduledTask(
        PROJECT_UNIT,
        fakeState({ currentStage: 'PLANNING', currentStatus: 'pending' }),
        { type: 'at', runAt: '2026-06-01T00:00:00.000Z' },
      );
      expect(task.fallbackAt).toBeUndefined();
    });
  });

  describe('createScheduledTask guards', () => {
    it('refuses a non-Claude stage (e.g. IDEATION)', async () => {
      await expect(
        createScheduledTask(PROJECT_UNIT, fakeState({ currentStage: 'IDEATION' }), { type: 'at', runAt: '2026-01-01T00:00:00.000Z' }),
      ).rejects.toThrow(OrchestratorError);
    });

    it('refuses a stage that is not currently startable (e.g. already running)', async () => {
      await expect(
        createScheduledTask(
          PROJECT_UNIT,
          fakeState({ currentStage: 'PLANNING', currentStatus: 'running' }),
          { type: 'at', runAt: '2026-01-01T00:00:00.000Z' },
        ),
      ).rejects.toThrow(OrchestratorError);
    });
  });

  describe('task lifecycle: create / get / cancel', () => {
    it('creating a task replaces any prior one, and cancel deletes it', async () => {
      const first = await createScheduledTask(PROJECT_UNIT, fakeState(), { type: 'at', runAt: '2026-01-01T00:00:00.000Z' });
      const second = await createScheduledTask(PROJECT_UNIT, fakeState(), { type: 'at', runAt: '2026-02-01T00:00:00.000Z' });
      expect(second.id).not.toBe(first.id);

      const stored = await getScheduledTask(PROJECT_UNIT);
      expect(stored?.id).toBe(second.id);

      const cancelled = await cancelScheduledTask(PROJECT_UNIT);
      expect(cancelled?.id).toBe(second.id);
      expect(await getScheduledTask(PROJECT_UNIT)).toBeUndefined();
    });

    it('cancelling with nothing pending returns undefined', async () => {
      expect(await cancelScheduledTask(PROJECT_UNIT)).toBeUndefined();
    });
  });

  describe('end-to-end: a review-decision schedule defers auto-advance, and the ticker fires it', () => {
    let app: FastifyInstance;
    const runs: string[] = [];

    const planningFn: QueryFn = async function* () {
      runs.push('PLANNING');
      const state = await loadState(PROJECT_INTEGRATION);
      const loopId = state!.currentLoopId;
      await fs.mkdir(paths.planDir(PROJECT_INTEGRATION, loopId), { recursive: true });
      await fs.writeFile(
        paths.planMdPath(PROJECT_INTEGRATION, loopId),
        writeFrontmatterDoc({ loopId, summary: 'scheduled plan' }, '# Plan\n\nDo the thing, later.'),
        'utf8',
      );
      yield {
        type: 'result',
        subtype: 'success',
        session_id: 'fake-planning-scheduled',
        uuid: 'res-fake-planning-scheduled',
        duration_ms: 1,
        duration_api_ms: 1,
        is_error: false,
        num_turns: 1,
        result: 'done',
        stop_reason: 'tool_use',
        total_cost_usd: 0.01,
        usage: {},
        modelUsage: {},
        permission_denials: [],
      } as any;
    };

    async function waitForStage(stage: string, timeoutMs = 5000): Promise<void> {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        const state = await loadState(PROJECT_INTEGRATION);
        if (state?.currentStage === stage && state.currentStatus !== 'running') return;
        await new Promise((r) => setTimeout(r, 25));
      }
      const state = await loadState(PROJECT_INTEGRATION);
      throw new Error(`timed out waiting for ${stage}; stuck at ${state?.currentStage}/${state?.currentStatus}`);
    }

    beforeAll(async () => {
      registerStageHandler('PLANNING', new PlanningStageHandler(new ClaudeClient(planningFn)));
      configureAutoAdvance({ enabled: true, maxConcurrent: 2 });

      app = await buildServer();
      await app.ready();

      const res = await app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: { name: 'Test Scheduler Integration', description: 'Scheduler fixture.' },
      });
      expect(res.statusCode).toBe(201);
    });

    afterAll(async () => {
      configureAutoAdvance({ enabled: false, maxConcurrent: 1 });
      await app.close();
    });

    it('a scheduled loop start parks on PLANNING/pending instead of auto-advancing', async () => {
      const runAt = new Date(Date.now() + 3600_000).toISOString();
      const res = await app.inject({
        method: 'POST',
        url: `/api/projects/${PROJECT_INTEGRATION}/loops`,
        payload: { title: 'Deferred idea', ideaMarkdown: 'Build it later.', schedule: { type: 'at', runAt } },
      });
      expect(res.statusCode).toBe(201);

      // Give auto-advance every chance to misfire past the schedule.
      await new Promise((r) => setTimeout(r, 150));
      const state = await loadState(PROJECT_INTEGRATION);
      expect(state?.currentStage).toBe('PLANNING');
      expect(state?.currentStatus).toBe('pending');
      expect(runs).toEqual([]);

      const task = await getScheduledTask(PROJECT_INTEGRATION);
      expect(task?.trigger).toEqual({ type: 'at', runAt });
    });

    it('a tick before runAt does nothing', async () => {
      await tickSchedulerOnce(new Date());
      const state = await loadState(PROJECT_INTEGRATION);
      expect(state?.currentStatus).toBe('pending');
      expect(runs).toEqual([]);
      expect(await getScheduledTask(PROJECT_INTEGRATION)).toBeDefined();
    });

    it('a tick at/after runAt fires the stage and clears the task', async () => {
      const task = await getScheduledTask(PROJECT_INTEGRATION);
      const runAt = new Date((task!.trigger as { type: 'at'; runAt: string }).runAt);

      await tickSchedulerOnce(runAt);
      await waitForStage('PLAN_REVIEW');

      expect(runs).toEqual(['PLANNING']);
      expect(await getScheduledTask(PROJECT_INTEGRATION)).toBeUndefined();

      const lastRun = await readScheduleLastRun(PROJECT_INTEGRATION);
      expect(lastRun?.ok).toBe(true);
      expect(lastRun?.stage).toBe('PLANNING');
    });

    it('a task superseded by a manual Start before its tick is dropped silently', async () => {
      // Reject to get PLANNING back into a startable status without depending
      // on later stages' handlers being registered.
      const rejectRes = await app.inject({
        method: 'POST',
        url: `/api/projects/${PROJECT_INTEGRATION}/stage/review`,
        payload: { status: 'rejected', notes: 'again', schedule: { type: 'at', runAt: new Date(Date.now() + 3600_000).toISOString() } },
      });
      expect(rejectRes.statusCode).toBe(200);

      const beforeRuns = runs.length;
      const task = await getScheduledTask(PROJECT_INTEGRATION);
      expect(task).toBeDefined();

      // Human starts it manually, ahead of the scheduled time.
      const startRes = await app.inject({ method: 'POST', url: `/api/projects/${PROJECT_INTEGRATION}/stage/start`, payload: {} });
      expect(startRes.statusCode).toBe(200);
      await waitForStage('PLAN_REVIEW');
      expect(runs.length).toBe(beforeRuns + 1);

      const lastRunBefore = await readScheduleLastRun(PROJECT_INTEGRATION);

      // The stale task is still on disk (nothing cancelled it) until the next tick.
      await tickSchedulerOnce(new Date((task!.trigger as { type: 'at'; runAt: string }).runAt));

      // Dropped silently: no extra run, no last-run write for it.
      expect(runs.length).toBe(beforeRuns + 1);
      expect(await getScheduledTask(PROJECT_INTEGRATION)).toBeUndefined();
      expect(await readScheduleLastRun(PROJECT_INTEGRATION)).toEqual(lastRunBefore);
    });
  });

  describe('standalone routes: GET/POST/DELETE /:id/schedule', () => {
    let app: FastifyInstance;

    beforeAll(async () => {
      app = await buildServer();
      await app.ready();
      const res = await app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: { name: 'Test Scheduler Routes', description: 'Route fixture.' },
      });
      expect(res.statusCode).toBe(201);
      // Park the project on a startable stage without auto-advance running:
      // start a loop with auto-advance disabled (module-level default) so it
      // parks on PLANNING/pending for the schedule routes to target.
      const loopRes = await app.inject({
        method: 'POST',
        url: `/api/projects/${PROJECT_ROUTES}/loops`,
        payload: { title: 'Route fixture idea', ideaMarkdown: 'Exercise the routes.' },
      });
      expect(loopRes.statusCode).toBe(201);
    });

    afterAll(async () => {
      await app.close();
    });

    it('GET reports no task and the scheduler config when nothing is scheduled', async () => {
      const res = await app.inject({ method: 'GET', url: `/api/projects/${PROJECT_ROUTES}/schedule` });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.task).toBeUndefined();
      expect(typeof body.enabled).toBe('boolean');
      expect(typeof body.pollIntervalMs).toBe('number');
    });

    it('POST creates a task, GET reflects it, DELETE cancels it', async () => {
      const runAt = new Date(Date.now() + 3600_000).toISOString();
      const postRes = await app.inject({
        method: 'POST',
        url: `/api/projects/${PROJECT_ROUTES}/schedule`,
        payload: { trigger: { type: 'at', runAt } },
      });
      expect(postRes.statusCode).toBe(201);
      expect(postRes.json().trigger).toEqual({ type: 'at', runAt });

      const getRes = await app.inject({ method: 'GET', url: `/api/projects/${PROJECT_ROUTES}/schedule` });
      expect(getRes.json().task?.trigger).toEqual({ type: 'at', runAt });

      const deleteRes = await app.inject({ method: 'DELETE', url: `/api/projects/${PROJECT_ROUTES}/schedule` });
      expect(deleteRes.statusCode).toBe(200);

      const getAfter = await app.inject({ method: 'GET', url: `/api/projects/${PROJECT_ROUTES}/schedule` });
      expect(getAfter.json().task).toBeUndefined();
    });

    it('DELETE with nothing scheduled 404s', async () => {
      const res = await app.inject({ method: 'DELETE', url: `/api/projects/${PROJECT_ROUTES}/schedule` });
      expect(res.statusCode).toBe(404);
    });

    it('routes 404 for an unknown project', async () => {
      const res = await app.inject({ method: 'GET', url: '/api/projects/does-not-exist/schedule' });
      expect(res.statusCode).toBe(404);
    });
  });
});
