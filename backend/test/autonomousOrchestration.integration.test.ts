import fs from 'node:fs/promises';
import type { SDKControlGetUsageResponse } from '@anthropic-ai/claude-agent-sdk';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server.js';
import { invalidatePlanUsageCache, registerUsageProbe } from '../src/claude/planUsageService.js';
import type { UsageProbe } from '../src/claude/usageProbe.js';
import { applyReview, configureAutoAdvance, loadState, OrchestratorError } from '../src/orchestrator/orchestrator.js';
import { getScheduledTask, tickSchedulerOnce } from '../src/orchestrator/scheduler.js';
import * as paths from '../src/projects/paths.js';
import type { PipelineState } from '../src/projects/schemas.js';

/**
 * Autonomous Mode's orchestrator control flow: `triggerAutonomousReview`
 * auto-approving gates from `completeStage`, `scheduleAutoAdvance`'s
 * AUTO_ADVANCE bypass for autonomous loops, and the high-usage deferral
 * routed through the existing Task Scheduler. Fully offline -- no Claude
 * subprocess, no real handler registered for any stage, so every gate is
 * reached via `POST /stage/complete-stub`, the same zero-cost pattern
 * `loopLifecycle.integration.test.ts` and `autoAdvance.integration.test.ts`
 * already use.
 */

async function waitForState(
  projectId: string,
  predicate: (state: PipelineState) => boolean,
  timeoutMs = 5000,
): Promise<PipelineState> {
  const start = Date.now();
  for (;;) {
    const state = await loadState(projectId);
    if (state && predicate(state)) return state;
    if (Date.now() - start >= timeoutMs) {
      throw new Error(
        `timed out waiting for condition on ${projectId}; stuck at ${state?.currentStage}/${state?.currentStatus}`,
      );
    }
    await new Promise((r) => setTimeout(r, 25));
  }
}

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

function clearProbe(): void {
  registerUsageProbe({ probe: async () => undefined } as unknown as UsageProbe);
  invalidatePlanUsageCache();
}

const PROJECT_AUTO = 'test-autonomous-orch-auto';
const PROJECT_HIGH_USAGE = 'test-autonomous-orch-highusage';
const PROJECT_NON_AUTO = 'test-autonomous-orch-nonauto';
const PROJECT_RACE = 'test-autonomous-orch-race';
const ALL_PROJECT_IDS = [PROJECT_AUTO, PROJECT_HIGH_USAGE, PROJECT_NON_AUTO, PROJECT_RACE];

describe('Autonomous Mode: orchestrator control flow', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    for (const id of ALL_PROJECT_IDS) {
      await fs.rm(paths.projectDir(id), { recursive: true, force: true });
    }
    // Global auto-advance OFF throughout this suite: the whole point is
    // proving an autonomous loop chains anyway (bypassing this), while a
    // non-autonomous loop's behavior under it is unchanged.
    configureAutoAdvance({ enabled: false, maxConcurrent: 2 });
    app = await buildServer();
    await app.ready();

    for (const id of ALL_PROJECT_IDS) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/projects',
        payload: { name: id, description: 'Autonomous orchestration fixture.' },
      });
      expect(res.statusCode).toBe(201);
    }
  });

  afterAll(async () => {
    configureAutoAdvance({ enabled: false, maxConcurrent: 1 });
    clearProbe();
    await app.close();
    for (const id of ALL_PROJECT_IDS) {
      await fs.rm(paths.projectDir(id), { recursive: true, force: true });
    }
  });

  afterEach(() => {
    clearProbe();
  });

  it('an autonomous loop auto-approves PLAN_REVIEW and auto-starts AGENT_DESIGN with no applyReview call from the test, even with global auto-advance off', async () => {
    const created = await app.inject({
      method: 'POST',
      url: `/api/projects/${PROJECT_AUTO}/loops`,
      payload: { title: 'Autonomous chain', ideaMarkdown: 'Go on without me.', autonomous: true },
    });
    expect(created.statusCode).toBe(201);
    const loopId = created.json().currentLoopId as string;

    // PLANNING must start immediately off loop-start: autonomous bypasses
    // global AUTO_ADVANCE=false there exactly as it does at a review gate.
    await waitForState(PROJECT_AUTO, (s) => s.currentStage === 'PLANNING' && s.currentStatus === 'running');

    const done = await app.inject({
      method: 'POST',
      url: `/api/projects/${PROJECT_AUTO}/stage/complete-stub`,
      payload: { summary: 'stub plan' },
    });
    expect(done.statusCode).toBe(200);

    // No test code ever calls applyReview: the gate must approve itself and
    // chain straight into AGENT_DESIGN's own (handler-less) running state.
    const state = await waitForState(
      PROJECT_AUTO,
      (s) => s.currentStage === 'AGENT_DESIGN' && s.currentStatus === 'running',
    );
    expect(state.currentStage).toBe('AGENT_DESIGN');

    const review = JSON.parse(await fs.readFile(paths.planReviewPath(PROJECT_AUTO, loopId), 'utf8'));
    expect(review.status).toBe('approved');
  });

  it('still approves the gate but defers the next stage start when plan usage is high', async () => {
    fakeProbe({ five_hour: { utilization: 96, resets_at: new Date(Date.now() + 200).toISOString() } });

    const created = await app.inject({
      method: 'POST',
      url: `/api/projects/${PROJECT_HIGH_USAGE}/loops`,
      payload: {
        title: 'Deferred chain',
        ideaMarkdown: 'Wait for capacity.',
        autonomous: true,
        // The route layer's own proactive high-usage guard (checkHighUsage)
        // would otherwise 409 this loop-start before autonomous mode's own
        // gate-level check ever gets a chance to run.
        acknowledgeRisks: true,
      },
    });
    expect(created.statusCode).toBe(201);
    const loopId = created.json().currentLoopId as string;

    await waitForState(PROJECT_HIGH_USAGE, (s) => s.currentStage === 'PLANNING' && s.currentStatus === 'running');

    const done = await app.inject({
      method: 'POST',
      url: `/api/projects/${PROJECT_HIGH_USAGE}/stage/complete-stub`,
      payload: { summary: 'stub plan' },
    });
    expect(done.statusCode).toBe(200);

    // The gate approves immediately regardless of usage...
    const state = await waitForState(
      PROJECT_HIGH_USAGE,
      (s) => s.currentStage === 'AGENT_DESIGN' && s.currentStatus === 'pending',
    );
    expect(state.currentStatus).toBe('pending');
    const review = JSON.parse(await fs.readFile(paths.planReviewPath(PROJECT_HIGH_USAGE, loopId), 'utf8'));
    expect(review.status).toBe('approved');

    // ...but AGENT_DESIGN must not actually start until the scheduler ticks
    // past the deferred deadline -- this is the existing
    // applyReview({schedule}) -> createScheduledTask -> tickSchedulerOnce ->
    // runDueTask path, reused verbatim rather than a parallel mechanism.
    const task = await getScheduledTask(PROJECT_HIGH_USAGE);
    expect(task?.trigger).toEqual({ type: 'next_5h_reset' });
    expect((await loadState(PROJECT_HIGH_USAGE))?.currentStatus).toBe('pending');

    clearProbe();
    await tickSchedulerOnce(new Date(Date.now() + 1000));

    await waitForState(
      PROJECT_HIGH_USAGE,
      (s) => s.currentStage === 'AGENT_DESIGN' && s.currentStatus === 'running',
    );
    expect(await getScheduledTask(PROJECT_HIGH_USAGE)).toBeUndefined();
  });

  it('a non-autonomous loop is unchanged: no auto-start at loop-open, and a gate reached via complete-stub stays awaiting_review with no scheduled task', async () => {
    const created = await app.inject({
      method: 'POST',
      url: `/api/projects/${PROJECT_NON_AUTO}/loops`,
      payload: { title: 'Manual chain', ideaMarkdown: 'Wait for a human.' },
    });
    expect(created.statusCode).toBe(201);

    // With global auto-advance off and no autonomous flag, PLANNING must NOT
    // auto-start off the back of loop start -- the regression check for
    // moving scheduleAutoAdvance's early-return inside its fire-and-forget IIFE.
    await new Promise((r) => setTimeout(r, 150));
    let state = await loadState(PROJECT_NON_AUTO);
    expect(state?.currentStage).toBe('PLANNING');
    expect(state?.currentStatus).toBe('pending');

    const start = await app.inject({ method: 'POST', url: `/api/projects/${PROJECT_NON_AUTO}/stage/start` });
    expect(start.statusCode).toBe(200);

    const done = await app.inject({
      method: 'POST',
      url: `/api/projects/${PROJECT_NON_AUTO}/stage/complete-stub`,
      payload: { summary: 'stub plan' },
    });
    expect(done.statusCode).toBe(200);

    await new Promise((r) => setTimeout(r, 200));
    state = await loadState(PROJECT_NON_AUTO);
    expect(state?.currentStage).toBe('PLAN_REVIEW');
    expect(state?.currentStatus).toBe('awaiting_review');
    expect(await getScheduledTask(PROJECT_NON_AUTO)).toBeUndefined();
  });

  it('a second review decision on an already-resolved gate throws cleanly, the race applyReview must tolerate', async () => {
    const created = await app.inject({
      method: 'POST',
      url: `/api/projects/${PROJECT_RACE}/loops`,
      payload: { title: 'Race chain', ideaMarkdown: 'Two hands on the wheel.' },
    });
    expect(created.statusCode).toBe(201);

    await app.inject({ method: 'POST', url: `/api/projects/${PROJECT_RACE}/stage/start` });
    await app.inject({
      method: 'POST',
      url: `/api/projects/${PROJECT_RACE}/stage/complete-stub`,
      payload: { summary: 'stub plan' },
    });

    // Simulates whichever side of the race -- the human or the background
    // `triggerAutonomousReview` -- lands first.
    const first = await applyReview(PROJECT_RACE, { status: 'approved' });
    expect(first.currentStage).toBe('AGENT_DESIGN');

    // Simulates the losing side arriving a moment later at a gate the first
    // call already resolved. `triggerAutonomousReview`'s catch block relies
    // on exactly this throwing (via applyReview's own canTransition guard)
    // rather than corrupting state -- it swallows the error into a log +
    // event and leaves the winning decision standing.
    await expect(applyReview(PROJECT_RACE, { status: 'approved' })).rejects.toThrow(OrchestratorError);

    const state = await loadState(PROJECT_RACE);
    expect(state?.currentStage).toBe('AGENT_DESIGN');
    expect(state?.currentStatus).toBe('pending');
  });
});
