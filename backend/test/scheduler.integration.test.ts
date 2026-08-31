import fs from 'node:fs/promises';
import type { SDKControlGetUsageResponse } from '@anthropic-ai/claude-agent-sdk';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server.js';
import { ClaudeClient, type QueryFn } from '../src/claude/client.js';
import {
  invalidatePlanUsageCache,
  registerUsageProbe,
} from '../src/claude/planUsageService.js';
import type { UsageProbe } from '../src/claude/usageProbe.js';
import { SUBMIT_PLAN_TOOL } from '../src/claude/tools/submissionTools.js';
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
  evaluateDue,
  getScheduledTask,
  isDue,
  readScheduleLastRun,
  tickSchedulerOnce,
} from '../src/orchestrator/scheduler.js';
import { PlanningStageHandler } from '../src/orchestrator/stages/planning.js';
import * as paths from '../src/projects/paths.js';
import { listIdeationEntries } from '../src/projects/ideationStore.js';
import { createProject } from '../src/projects/projectStore.js';
import {
  planSubmissionSchema,
  type PipelineState,
  type ScheduledTask,
  type ScheduleTrigger,
} from '../src/projects/schemas.js';
import { callSdkTool } from './testHelpers.js';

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
const PROJECT_LOOP_BODY = 'test-scheduler-loop-body';
const ALL_PROJECT_IDS = [PROJECT_UNIT, PROJECT_INTEGRATION, PROJECT_ROUTES, PROJECT_LOOP_BODY];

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

  /**
   * The scheduler's correctness rests on every condition in `evaluateDue`
   * being MONOTONE — true once, true thereafter — because a 60-second poll
   * loop can only sample the world, and a condition that is briefly true is a
   * condition it will usually miss.
   *
   * The bug these cover: `isDue` used to compare `now` against the *live*
   * `resets_at`, which advances by a whole window at the exact instant it
   * would be reached. The condition was therefore observable only for as long
   * as `getPlanUsage()`'s 5-minute cache kept serving the pre-rollover value,
   * and when a tick coincided with a cache refresh the reset was missed
   * outright. Observed in the wild on 2026-08-31: loop-0005's AGENT_DESIGN
   * task sat through its own weekly reset and could then only have fired via
   * `fallbackAt`, six days late.
   *
   * The fix is to resolve the boundary ONCE at creation into `dueAt`, so
   * nothing the scheduler compares against can move underneath it.
   */
  describe('evaluateDue — the deadline is fixed at creation, not re-read', () => {
    function fakeProbe(
      rateLimits: Record<string, { utilization: number | null; resets_at: string | null }>,
    ): void {
      registerUsageProbe({
        probe: async () =>
          ({
            rate_limits_available: true,
            rate_limits: rateLimits,
            subscription_type: 'pro',
          }) as unknown as SDKControlGetUsageResponse,
      } as unknown as UsageProbe);
      invalidatePlanUsageCache();
    }

    function resetTask(overrides: Partial<ScheduledTask> = {}): ScheduledTask {
      return {
        id: 't-reset',
        loopId: 'loop-0001',
        stage: 'PLANNING',
        trigger: { type: 'next_weekly_reset' },
        createdAt: '2026-01-01T00:00:00.000Z',
        // Deliberately far out: every assertion below must be decided by the
        // branch under test, never by the fail-open deadline.
        fallbackAt: '2027-01-01T00:00:00.000Z',
        dueAt: '2027-01-01T00:00:00.000Z',
        ...overrides,
      };
    }

    const NOW = new Date('2026-01-02T00:00:00.000Z');

    afterEach(() => {
      // Restore the suite-wide "no probe" world the other tests assume.
      registerUsageProbe({ probe: async () => undefined } as unknown as UsageProbe);
      invalidatePlanUsageCache();
    });

    /**
     * THE regression test for the loop-0005 miss. The task's boundary has just
     * passed, and the probe — as the real one does — already reports the *next*
     * window's `resets_at`. Under the old live comparison this was false
     * forever; against a recorded `dueAt` it is simply true.
     */
    it('fires the tick after its recorded boundary, even though the probe has already moved on', async () => {
      const BOUNDARY = '2026-08-31T16:59:59.687Z';
      const task = resetTask({
        dueAt: BOUNDARY,
        fallbackAt: '2026-09-06T16:54:38.084Z',
        // Not the branch under test — the probe states below keep the window
        // in breach right up to the boundary so only the deadline can fire it.
        createdWhileConstrained: true,
      });

      // A tick a minute before the reset: window still full, boundary not
      // reached. Not due, and correctly so.
      fakeProbe({ seven_day: { utilization: 96, resets_at: BOUNDARY } });
      expect(await isDue(task, new Date('2026-08-31T16:58:59Z'))).toBe(false);

      // The window rolls over. This is the whole bug: `resets_at` does not
      // stand still to be observed, it jumps a week ahead at the very instant
      // it is reached. Against the live value the task was never due again
      // until `fallbackAt`; against its recorded `dueAt` it simply is.
      fakeProbe({ seven_day: { utilization: 96, resets_at: '2026-09-07T16:59:59.687Z' } });
      const due = await evaluateDue(task, new Date('2026-08-31T17:00:59Z'));
      expect(due.due).toBe(true);
      expect(due.reason).toBe('deadline');
    });

    it('needs no probe at all to reach its deadline', async () => {
      registerUsageProbe({ probe: async () => undefined } as unknown as UsageProbe);
      invalidatePlanUsageCache();
      const task = resetTask({ dueAt: '2026-01-01T12:00:00.000Z' });
      expect(await isDue(task, NOW)).toBe(true);
    });

    /**
     * The capacity signal, and the gate on it. A reset trigger means "wait
     * until I have capacity again" only for a task created *because* usage was
     * high; a human deferring at 2% meant what they said.
     */
    it('fires early on recovered capacity when the task was created constrained', async () => {
      fakeProbe({ seven_day: { utilization: 3, resets_at: null } });
      const due = await evaluateDue(resetTask({ createdWhileConstrained: true }), NOW);
      expect(due.due).toBe(true);
      expect(due.reason).toBe('capacity');
    });

    it('does NOT fire early on a deliberate deferral made while usage was low', async () => {
      fakeProbe({ seven_day: { utilization: 3, resets_at: null } });
      expect(await isDue(resetTask({ createdWhileConstrained: false }), NOW)).toBe(false);
      // A task written before the flag existed must not be assumed constrained.
      expect(await isDue(resetTask({ createdWhileConstrained: undefined }), NOW)).toBe(false);
    });

    it('keeps waiting while the window it names is still constrained', async () => {
      fakeProbe({ seven_day: { utilization: 95, resets_at: null } });
      expect(await isDue(resetTask({ createdWhileConstrained: true }), NOW)).toBe(false);
    });

    it('never mistakes unknown for recovered', async () => {
      // Utilization itself unknown: `evaluateHighUsage` reports no breach for
      // it, which must not read as "capacity is free".
      fakeProbe({ seven_day: { utilization: null, resets_at: null } });
      expect(await isDue(resetTask({ createdWhileConstrained: true }), NOW)).toBe(false);

      // No probe at all: same answer, for the same reason.
      registerUsageProbe({ probe: async () => undefined } as unknown as UsageProbe);
      invalidatePlanUsageCache();
      expect(await isDue(resetTask({ createdWhileConstrained: true }), NOW)).toBe(false);
    });

    it('reads the window the trigger names, not whichever one happens to be free', async () => {
      fakeProbe({
        five_hour: { utilization: 0, resets_at: null },
        seven_day: { utilization: 97, resets_at: null },
      });
      const weekly = resetTask({ createdWhileConstrained: true });
      const fiveHour = resetTask({
        trigger: { type: 'next_5h_reset' },
        createdWhileConstrained: true,
      });
      expect(await isDue(weekly, NOW)).toBe(false);
      expect(await isDue(fiveHour, NOW)).toBe(true);
    });

    it('derives a deadline for a task written before dueAt existed', async () => {
      // loop-0005's shape exactly: no dueAt, no createdWhileConstrained.
      const legacy: ScheduledTask = {
        id: 'tym1xc2r',
        loopId: 'loop-0005',
        stage: 'AGENT_DESIGN',
        trigger: { type: 'next_weekly_reset' },
        createdAt: '2026-08-30T16:39:38.084Z',
        fallbackAt: '2026-09-06T16:54:38.084Z',
      };
      expect(await isDue(legacy, new Date('2026-09-01T00:00:00Z'))).toBe(false);
      expect(await isDue(legacy, new Date('2026-09-06T17:00:00Z'))).toBe(true);
    });

    it('an `at` task is decided by its own timestamp and never consults the probe', async () => {
      fakeProbe({ seven_day: { utilization: 0, resets_at: null } });
      const at: ScheduledTask = {
        id: 't-at',
        loopId: 'loop-0001',
        stage: 'PLANNING',
        trigger: { type: 'at', runAt: '2026-01-03T00:00:00.000Z' },
        createdAt: '2026-01-01T00:00:00.000Z',
      };
      expect(await isDue(at, new Date('2026-01-02T23:59:59.000Z'))).toBe(false);
      expect(await isDue(at, new Date('2026-01-03T00:00:00.000Z'))).toBe(true);
    });
  });

  /**
   * `createScheduledTask` is the only place the usage probe is consulted for a
   * reset trigger. Snapshotting the boundary here is what makes `evaluateDue`
   * monotone later.
   */
  describe('createScheduledTask snapshots the reset boundary', () => {
    afterEach(() => {
      registerUsageProbe({ probe: async () => undefined } as unknown as UsageProbe);
      invalidatePlanUsageCache();
    });

    it('records the window the probe reports, and whether it was constrained', async () => {
      registerUsageProbe({
        probe: async () =>
          ({
            rate_limits_available: true,
            subscription_type: 'pro',
            rate_limits: {
              seven_day: { utilization: 96, resets_at: '2026-01-04T10:00:00.000Z' },
            },
          }) as unknown as SDKControlGetUsageResponse,
      } as unknown as UsageProbe);
      invalidatePlanUsageCache();

      const task = await createScheduledTask(
        PROJECT_UNIT,
        fakeState(),
        { type: 'next_weekly_reset' },
        {},
        new Date('2026-01-01T00:00:00.000Z'),
      );
      expect(task.dueAt).toBe('2026-01-04T10:00:00.000Z');
      expect(task.createdWhileConstrained).toBe(true);
      await cancelScheduledTask(PROJECT_UNIT);
    });

    it('falls back to fallbackAt when the probe has nothing to say', async () => {
      const task = await createScheduledTask(
        PROJECT_UNIT,
        fakeState(),
        { type: 'next_weekly_reset' },
        {},
        new Date('2026-01-01T00:00:00.000Z'),
      );
      expect(task.dueAt).toBe(task.fallbackAt);
      expect(task.createdWhileConstrained).toBe(false);
      await cancelScheduledTask(PROJECT_UNIT);
    });

    it('clamps to fallbackAt if the probe reports a boundary beyond it', async () => {
      registerUsageProbe({
        probe: async () =>
          ({
            rate_limits_available: true,
            subscription_type: 'pro',
            rate_limits: {
              seven_day: { utilization: 10, resets_at: '2099-01-01T00:00:00.000Z' },
            },
          }) as unknown as SDKControlGetUsageResponse,
      } as unknown as UsageProbe);
      invalidatePlanUsageCache();

      const task = await createScheduledTask(
        PROJECT_UNIT,
        fakeState(),
        { type: 'next_weekly_reset' },
        {},
        new Date('2026-01-01T00:00:00.000Z'),
      );
      expect(task.dueAt).toBe(task.fallbackAt);
      await cancelScheduledTask(PROJECT_UNIT);
    });

    it('an `at` trigger takes its own timestamp and no probe reading', async () => {
      const runAt = '2026-06-01T09:00:00.000Z';
      const task = await createScheduledTask(PROJECT_UNIT, fakeState(), { type: 'at', runAt });
      expect(task.dueAt).toBe(runAt);
      expect(task.fallbackAt).toBeUndefined();
      await cancelScheduledTask(PROJECT_UNIT);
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

    const planningFn: QueryFn = async function* ({ options }) {
      runs.push('PLANNING');
      const submission = planSubmissionSchema.parse({
        markdown: '# Plan\n\nDo the thing, later.',
        summary: 'scheduled plan',
        risks: [],
        openQuestions: [],
      });
      await callSdkTool(options!.mcpServers!.submissions as any, SUBMIT_PLAN_TOOL, submission);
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

    /**
     * The reason `runAt` is validated in the *route body* rather than inside
     * `createScheduledTask`: `applyReview` calls that only after review.json,
     * the artifact merge and any code/ revert have already been written, so a
     * throw there would 4xx a decision that had in fact been applied. Checked
     * at the boundary, the request is refused with the pipeline untouched —
     * the same "refuse before mutating" posture as the high-usage 409 and
     * DELETE /:id.
     */
    it('a review carrying a bad schedule.runAt is refused before the review is applied', async () => {
      const before = await loadState(PROJECT_INTEGRATION);
      expect(before?.currentStage).toBe('PLAN_REVIEW');
      const beforeRuns = runs.length;

      const res = await app.inject({
        method: 'POST',
        url: `/api/projects/${PROJECT_INTEGRATION}/stage/review`,
        payload: {
          status: 'approved',
          schedule: { type: 'at', runAt: new Date(Date.now() - 60_000).toISOString() },
        },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().message).toMatch(/runAt/);

      const after = await loadState(PROJECT_INTEGRATION);
      expect(after?.currentStage).toBe(before?.currentStage);
      expect(after?.currentStatus).toBe(before?.currentStatus);
      expect(after?.updatedAt).toBe(before?.updatedAt);
      expect(runs.length).toBe(beforeRuns);
      expect(await getScheduledTask(PROJECT_INTEGRATION)).toBeUndefined();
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

    /**
     * `runAt` used to be a bare `z.string()` on the persisted trigger schema,
     * which every route reused as its request-body schema. Two bad values got
     * straight through to disk:
     *
     *   - unparseable ("whenever"): `isDue` compares `now >= new Date(runAt)`,
     *     which is `false` against a NaN date *forever* — the task showed as
     *     pending in the GUI and could never fire.
     *   - already past: due on the very next tick, so "defer this" silently
     *     became "start it now", spending money immediately. A local-vs-UTC
     *     mix-up is enough to produce one.
     *
     * `scheduleTriggerInputSchema` now refuses both at the boundary, and these
     * assert the *400 and* the absence of any persisted task — refusing after
     * writing would be no better than not refusing.
     */
    describe('runAt validation', () => {
      afterEach(async () => {
        // Belt and braces: no test here should create a task, but a
        // regression that does must not leak into the next one.
        await cancelScheduledTask(PROJECT_ROUTES);
      });

      it('refuses an unparseable runAt with a 400 and writes nothing', async () => {
        const res = await app.inject({
          method: 'POST',
          url: `/api/projects/${PROJECT_ROUTES}/schedule`,
          payload: { trigger: { type: 'at', runAt: 'whenever' } },
        });
        expect(res.statusCode).toBe(400);
        expect(res.json().message).toMatch(/runAt/);
        expect(await getScheduledTask(PROJECT_ROUTES)).toBeUndefined();
      });

      it('refuses an already-past runAt with a 400 and writes nothing', async () => {
        const res = await app.inject({
          method: 'POST',
          url: `/api/projects/${PROJECT_ROUTES}/schedule`,
          payload: { trigger: { type: 'at', runAt: new Date(Date.now() - 60_000).toISOString() } },
        });
        expect(res.statusCode).toBe(400);
        expect(res.json().message).toMatch(/future/);
        expect(await getScheduledTask(PROJECT_ROUTES)).toBeUndefined();
      });

      it('still accepts a future runAt', async () => {
        const runAt = new Date(Date.now() + 3600_000).toISOString();
        const res = await app.inject({
          method: 'POST',
          url: `/api/projects/${PROJECT_ROUTES}/schedule`,
          payload: { trigger: { type: 'at', runAt } },
        });
        expect(res.statusCode).toBe(201);
        expect((await getScheduledTask(PROJECT_ROUTES))?.trigger).toEqual({ type: 'at', runAt });
      });

      it('leaves the two reset triggers — which carry no runAt — alone', async () => {
        const res = await app.inject({
          method: 'POST',
          url: `/api/projects/${PROJECT_ROUTES}/schedule`,
          payload: { trigger: { type: 'next_5h_reset' } },
        });
        expect(res.statusCode).toBe(201);
        expect((await getScheduledTask(PROJECT_ROUTES))?.trigger).toEqual({ type: 'next_5h_reset' });
      });

      /**
       * The third body that carries a trigger (`routes/pipeline.ts`'s
       * `startLoopBody`; `reviewBody` is covered above). Worth its own case
       * because this handler *creates* the ideation entry inline: the body is
       * parsed before any of that runs, so a refusal must leave the project
       * exactly as it found it rather than stranding a half-started loop.
       */
      it('refuses a bad schedule on POST /:id/loops before any loop is created', async () => {
        const createRes = await app.inject({
          method: 'POST',
          url: '/api/projects',
          payload: { name: 'Test Scheduler Loop Body', description: 'Loop-body fixture.' },
        });
        expect(createRes.statusCode).toBe(201);

        const res = await app.inject({
          method: 'POST',
          url: `/api/projects/${PROJECT_LOOP_BODY}/loops`,
          payload: {
            title: 'Should never be created',
            ideaMarkdown: 'A body refused at parse time creates nothing.',
            schedule: { type: 'at', runAt: new Date(Date.now() - 60_000).toISOString() },
          },
        });
        expect(res.statusCode).toBe(400);
        expect(res.json().message).toMatch(/runAt/);

        // No pipeline state at all: `state.json` is first written by
        // `startLoop`, so its absence is the sharpest available proof that
        // nothing past the body parse ran.
        expect(await loadState(PROJECT_LOOP_BODY)).toBeNull();
        expect(await listIdeationEntries(PROJECT_LOOP_BODY)).toEqual([]);
        expect(await getScheduledTask(PROJECT_LOOP_BODY)).toBeUndefined();
      });
    });
  });

  /**
   * Catching up is the poll loop's whole point — a task due while the process
   * was restarting fires seconds late on the next tick. But a task due *days*
   * ago means the machine was off or the app was down that whole time, and
   * starting a paid Claude stage as a side effect of booting is a decision a
   * human should get to make. Past `SCHEDULER_MAX_OVERDUE_MS` the task is
   * consumed and the refusal recorded, rather than fired.
   */
  describe('a task too overdue to start automatically is dropped, loudly', () => {
    it('records a failed run and leaves the stage untouched', async () => {
      const state = await loadState(PROJECT_ROUTES);
      expect(state?.currentStage).toBe('PLANNING');
      expect(state?.currentStatus).toBe('pending');

      // Created before the outage, so it predates the route-level future-runAt
      // check by construction — exactly the shape this guard exists for.
      const threeDaysAgo = new Date(Date.now() - 3 * 24 * 3600_000).toISOString();
      await createScheduledTask(PROJECT_ROUTES, state!, { type: 'at', runAt: threeDaysAgo });

      await tickSchedulerOnce(new Date());

      // Consumed rather than left to retry forever...
      expect(await getScheduledTask(PROJECT_ROUTES)).toBeUndefined();

      // ...but recorded, so a refusal nobody was watching for is still visible.
      const lastRun = await readScheduleLastRun(PROJECT_ROUTES);
      expect(lastRun?.ok).toBe(false);
      expect(lastRun?.dueReason).toBe('deadline');
      expect(lastRun?.error).toMatch(/overdue|limit/i);

      // And the stage itself never started.
      const after = await loadState(PROJECT_ROUTES);
      expect(after?.currentStage).toBe('PLANNING');
      expect(after?.currentStatus).toBe('pending');
    });
  });
});
