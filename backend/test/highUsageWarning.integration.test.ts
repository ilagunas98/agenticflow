import fs from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server.js';
import { ClaudeClient, type QueryFn } from '../src/claude/client.js';
import { invalidatePlanUsageCache, registerUsageProbe } from '../src/claude/planUsageService.js';
import { SUBMIT_PLAN_TOOL } from '../src/claude/tools/submissionTools.js';
import type { UsageProbe } from '../src/claude/usageProbe.js';
import { loadState, readHistory, registerStageHandler } from '../src/orchestrator/orchestrator.js';
import { PlanningStageHandler } from '../src/orchestrator/stages/planning.js';
import * as paths from '../src/projects/paths.js';
import { planSubmissionSchema } from '../src/projects/schemas.js';
import { readFrontmatterDoc, writeFrontmatterDoc } from '../src/utils/markdown.js';
import { callSdkTool } from './testHelpers.js';

/**
 * Part C: the proactive, blocking usage check on the three routes that
 * directly start Claude work (`POST /:id/loops`, `/:id/stage/start`,
 * `/:id/stage/review`, all in api/routes/pipeline.ts's `checkHighUsage`).
 *
 * No real subprocess is ever spawned: a fake `UsageProbe` is registered via
 * the same `registerUsageProbe`/`invalidatePlanUsageCache` seam Part B's
 * `maybeSuggestScheduledRetry` uses, exactly like every other test in this
 * suite that touches plan usage. This test file gets its own isolated module
 * registry (vitest's default per-file isolation), so registering a probe here
 * cannot leak into other test files.
 */

function fakeUsageResponse(fiveHourPct: number, sevenDayPct: number) {
  return {
    session: {
      total_cost_usd: 0,
      total_api_duration_ms: 0,
      total_duration_ms: 0,
      total_lines_added: 0,
      total_lines_removed: 0,
      model_usage: {},
    },
    subscription_type: 'pro',
    rate_limits_available: true,
    rate_limits: {
      five_hour: { utilization: fiveHourPct, resets_at: '2026-08-30T10:00:00.000Z' },
      seven_day: { utilization: sevenDayPct, resets_at: '2026-09-05T00:00:00.000Z' },
    },
  } as any;
}

function fakeProbe(fiveHourPct: number, sevenDayPct: number): UsageProbe {
  return { async probe() { return fakeUsageResponse(fiveHourPct, sevenDayPct); } } as UsageProbe;
}

const HIGH_FIVE_HOUR = 95;
const HIGH_SEVEN_DAY = 40;

let sessionCounter = 0;
function nextSessionId(): string {
  sessionCounter += 1;
  return `fake-planning-${sessionCounter}`;
}

const planningFn: QueryFn = async function* ({ options }) {
  const sessionId = nextSessionId();
  const submission = planSubmissionSchema.parse({
    markdown: '# Plan\n\nDo the thing.',
    summary: 'usage-guard fixture plan',
    risks: [],
    openQuestions: [],
  });
  await callSdkTool(options!.mcpServers!.submissions as any, SUBMIT_PLAN_TOOL, submission);
  yield {
    type: 'result',
    subtype: 'success',
    session_id: sessionId,
    uuid: `res-${sessionId}`,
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

/**
 * `POST /api/projects` derives the project id from `slugify(name)` — never
 * echoes back a caller-chosen id — so `name` must slugify to exactly `id`
 * (already valid slug characters, so replacing hyphens with spaces round-trips).
 */
async function createProjectViaApi(app: FastifyInstance, id: string): Promise<void> {
  await fs.rm(paths.projectDir(id), { recursive: true, force: true });
  const name = id.replace(/-/g, ' ');
  const res = await app.inject({ method: 'POST', url: '/api/projects', payload: { name, description: 'fixture' } });
  expect(res.statusCode).toBe(201);
  expect(res.json().id).toBe(id);
}

/**
 * `startStage`/`applyReview` return as soon as the run is kicked off (or the
 * decision recorded); the stage handler itself completes asynchronously (see
 * orchestrator.ts's fire-and-forget `void (async () => {...})()`). Every
 * route call below must poll for the resulting state rather than assume it
 * landed synchronously — exactly like every other integration test in this
 * suite (`waitForStage` in autoAdvance/scheduler.integration.test.ts).
 */
async function waitForStage(id: string, stage: string, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const state = await loadState(id);
    if (state?.currentStage === stage && state.currentStatus !== 'running') return;
    await new Promise((r) => setTimeout(r, 25));
  }
  const state = await loadState(id);
  throw new Error(`timed out waiting for ${stage}; stuck at ${state?.currentStage}/${state?.currentStatus}`);
}

describe('Part C: proactive usage gate (api/routes/pipeline.ts)', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    registerStageHandler('PLANNING', new PlanningStageHandler(new ClaudeClient(planningFn)));
    app = await buildServer();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('no probe registered (default posture): nothing ever blocks, at any of the three routes', async () => {
    const id = 'test-usage-guard-no-probe';
    await createProjectViaApi(app, id);

    const loopsRes = await app.inject({
      method: 'POST',
      url: `/api/projects/${id}/loops`,
      payload: { title: 'idea', ideaMarkdown: 'body' },
    });
    expect(loopsRes.statusCode).toBe(201);
    expect((await loadState(id))?.currentStatus).toBe('pending');

    const startRes = await app.inject({ method: 'POST', url: `/api/projects/${id}/stage/start`, payload: {} });
    expect(startRes.statusCode).toBe(200);
    await waitForStage(id, 'PLAN_REVIEW');

    const reviewRes = await app.inject({
      method: 'POST',
      url: `/api/projects/${id}/stage/review`,
      payload: { status: 'approved' },
    });
    expect(reviewRes.statusCode).toBe(200);

    await fs.rm(paths.projectDir(id), { recursive: true, force: true });
  });

  it('a probe reporting both windows under threshold: nothing blocks even with acknowledgeRisks omitted', async () => {
    registerUsageProbe(fakeProbe(10, 5));
    invalidatePlanUsageCache();

    const id = 'test-usage-guard-low-usage';
    await createProjectViaApi(app, id);

    const loopsRes = await app.inject({
      method: 'POST',
      url: `/api/projects/${id}/loops`,
      payload: { title: 'idea', ideaMarkdown: 'body' },
    });
    expect(loopsRes.statusCode).toBe(201);

    const startRes = await app.inject({ method: 'POST', url: `/api/projects/${id}/stage/start`, payload: {} });
    expect(startRes.statusCode).toBe(200);
    await waitForStage(id, 'PLAN_REVIEW');

    const reviewRes = await app.inject({
      method: 'POST',
      url: `/api/projects/${id}/stage/review`,
      payload: { status: 'approved' },
    });
    expect(reviewRes.statusCode).toBe(200);

    await fs.rm(paths.projectDir(id), { recursive: true, force: true });
  });

  describe('with a high-usage probe registered (5-hour 95%, 7-day 40%)', () => {
    beforeAll(() => {
      registerUsageProbe(fakeProbe(HIGH_FIVE_HOUR, HIGH_SEVEN_DAY));
    });

    it('POST /:id/loops: 409 with breaches naming five_hour, and leaves zero state change', async () => {
      invalidatePlanUsageCache();
      const id = 'test-usage-guard-loops-block';
      await createProjectViaApi(app, id);

      expect(await loadState(id)).toBeNull();

      const res = await app.inject({
        method: 'POST',
        url: `/api/projects/${id}/loops`,
        payload: { title: 'idea', ideaMarkdown: 'body' },
      });
      expect(res.statusCode).toBe(409);
      const body = res.json();
      expect(body.error).toBe('high_usage_warning');
      expect(body.breaches).toEqual(
        expect.arrayContaining([expect.objectContaining({ window: 'five_hour', utilizationPct: HIGH_FIVE_HOUR })]),
      );

      // Zero state change: no loop was ever started for this project.
      expect(await loadState(id)).toBeNull();

      await fs.rm(paths.projectDir(id), { recursive: true, force: true });
    });

    it('POST /:id/loops: acknowledgeRisks:true proceeds normally', async () => {
      invalidatePlanUsageCache();
      const id = 'test-usage-guard-loops-ack';
      await createProjectViaApi(app, id);

      const res = await app.inject({
        method: 'POST',
        url: `/api/projects/${id}/loops`,
        payload: { title: 'idea', ideaMarkdown: 'body', acknowledgeRisks: true },
      });
      expect(res.statusCode).toBe(201);
      expect((await loadState(id))?.currentStage).toBe('PLANNING');
      expect((await loadState(id))?.currentStatus).toBe('pending');

      await fs.rm(paths.projectDir(id), { recursive: true, force: true });
    });

    it('POST /:id/loops: a schedule trigger bypasses the check even without acknowledgeRisks', async () => {
      invalidatePlanUsageCache();
      const id = 'test-usage-guard-loops-schedule';
      await createProjectViaApi(app, id);

      const runAt = new Date(Date.now() + 3600_000).toISOString();
      const res = await app.inject({
        method: 'POST',
        url: `/api/projects/${id}/loops`,
        payload: { title: 'idea', ideaMarkdown: 'body', schedule: { type: 'at', runAt } },
      });
      expect(res.statusCode).toBe(201);
      expect((await loadState(id))?.currentStage).toBe('PLANNING');
      expect((await loadState(id))?.currentStatus).toBe('pending');

      await fs.rm(paths.projectDir(id), { recursive: true, force: true });
    });

    it('POST /:id/stage/start: 409 without acknowledgeRisks, proceeds with it', async () => {
      const id = 'test-usage-guard-stage-start';
      await createProjectViaApi(app, id);

      invalidatePlanUsageCache();
      // Get the project onto a startable stage without tripping the gate at
      // /:id/loops (acknowledgeRisks:true is only for that setup step).
      const loopsRes = await app.inject({
        method: 'POST',
        url: `/api/projects/${id}/loops`,
        payload: { title: 'idea', ideaMarkdown: 'body', acknowledgeRisks: true },
      });
      expect(loopsRes.statusCode).toBe(201);

      invalidatePlanUsageCache();
      const blockedRes = await app.inject({ method: 'POST', url: `/api/projects/${id}/stage/start`, payload: {} });
      expect(blockedRes.statusCode).toBe(409);
      expect(blockedRes.json().error).toBe('high_usage_warning');
      // Stage never started.
      expect((await loadState(id))?.currentStage).toBe('PLANNING');
      expect((await loadState(id))?.currentStatus).toBe('pending');

      invalidatePlanUsageCache();
      const okRes = await app.inject({
        method: 'POST',
        url: `/api/projects/${id}/stage/start`,
        payload: { acknowledgeRisks: true },
      });
      expect(okRes.statusCode).toBe(200);
      await waitForStage(id, 'PLAN_REVIEW');
      expect((await loadState(id))?.currentStatus).toBe('awaiting_review');

      await fs.rm(paths.projectDir(id), { recursive: true, force: true });
    });

    it('POST /:id/stage/review: 409 without acknowledgeRisks records nothing; acknowledgeRisks:true records and advances', async () => {
      const id = 'test-usage-guard-review';
      await createProjectViaApi(app, id);

      invalidatePlanUsageCache();
      const loopsRes = await app.inject({
        method: 'POST',
        url: `/api/projects/${id}/loops`,
        payload: { title: 'idea', ideaMarkdown: 'body', acknowledgeRisks: true },
      });
      expect(loopsRes.statusCode).toBe(201);

      invalidatePlanUsageCache();
      const startRes = await app.inject({
        method: 'POST',
        url: `/api/projects/${id}/stage/start`,
        payload: { acknowledgeRisks: true },
      });
      expect(startRes.statusCode).toBe(200);
      await waitForStage(id, 'PLAN_REVIEW');
      expect((await loadState(id))?.currentStatus).toBe('awaiting_review');

      const historyBefore = await readHistory(id);

      invalidatePlanUsageCache();
      const blockedRes = await app.inject({
        method: 'POST',
        url: `/api/projects/${id}/stage/review`,
        payload: { status: 'approved' },
      });
      expect(blockedRes.statusCode).toBe(409);
      expect(blockedRes.json().error).toBe('high_usage_warning');

      // The review decision itself was not recorded — no new history entry.
      const historyAfterBlock = await readHistory(id);
      expect(historyAfterBlock.length).toBe(historyBefore.length);
      expect((await loadState(id))?.currentStage).toBe('PLAN_REVIEW');
      expect((await loadState(id))?.currentStatus).toBe('awaiting_review');

      invalidatePlanUsageCache();
      const okRes = await app.inject({
        method: 'POST',
        url: `/api/projects/${id}/stage/review`,
        payload: { status: 'approved', acknowledgeRisks: true },
      });
      expect(okRes.statusCode).toBe(200);

      const historyAfterAck = await readHistory(id);
      expect(historyAfterAck.length).toBeGreaterThan(historyBefore.length);

      await fs.rm(paths.projectDir(id), { recursive: true, force: true });
    });
  });

  describe('elevated-but-not-high usage (70%) + per-stage estimate gating', () => {
    // Between USAGE_ELEVATED_UTILIZATION_PCT (60, default) and
    // USAGE_HIGH_UTILIZATION_PCT (90, default): too low to trip the plain
    // high-usage check, but high enough that a *large* per-stage estimate
    // lowers the bar it's checked against (see checkHighUsage's `isLargeEstimate`
    // branch in api/routes/pipeline.ts).
    const MODERATE_PCT = 70;

    beforeAll(() => {
      registerUsageProbe(fakeProbe(MODERATE_PCT, 5));
    });

    it('passes through with no 409 when the upcoming stage has no large estimate recorded', async () => {
      const id = 'test-usage-guard-moderate-no-estimate';
      await createProjectViaApi(app, id);

      invalidatePlanUsageCache();
      const loopsRes = await app.inject({
        method: 'POST',
        url: `/api/projects/${id}/loops`,
        payload: { title: 'idea', ideaMarkdown: 'body' },
      });
      expect(loopsRes.statusCode).toBe(201);

      invalidatePlanUsageCache();
      const startRes = await app.inject({ method: 'POST', url: `/api/projects/${id}/stage/start`, payload: {} });
      expect(startRes.statusCode).toBe(200);
      await waitForStage(id, 'PLAN_REVIEW');

      // The fixture Planning run never submits stageEstimates, so plan.md's
      // frontmatter carries an empty list — nothing for AGENT_DESIGN to match.
      invalidatePlanUsageCache();
      const reviewRes = await app.inject({
        method: 'POST',
        url: `/api/projects/${id}/stage/review`,
        payload: { status: 'approved' },
      });
      expect(reviewRes.statusCode).toBe(200);
      expect((await loadState(id))?.currentStage).toBe('AGENT_DESIGN');
      expect((await loadState(id))?.currentStatus).toBe('pending');

      // No AGENT_DESIGN handler is registered in this file, so a pass-through
      // start simply leaves the stage `running` rather than completing it —
      // the point here is only that the gate did not 409.
      invalidatePlanUsageCache();
      const startAgentDesignRes = await app.inject({
        method: 'POST',
        url: `/api/projects/${id}/stage/start`,
        payload: {},
      });
      expect(startAgentDesignRes.statusCode).toBe(200);
      expect(startAgentDesignRes.json().currentStatus).toBe('running');

      await fs.rm(paths.projectDir(id), { recursive: true, force: true });
    });

    it('blocks with a 409 carrying estimatedTokens/estimatedStage when the upcoming stage has a large estimate for that exact stage', async () => {
      const id = 'test-usage-guard-moderate-large-estimate';
      await createProjectViaApi(app, id);

      invalidatePlanUsageCache();
      const loopsRes = await app.inject({
        method: 'POST',
        url: `/api/projects/${id}/loops`,
        payload: { title: 'idea', ideaMarkdown: 'body' },
      });
      expect(loopsRes.statusCode).toBe(201);

      invalidatePlanUsageCache();
      const startRes = await app.inject({ method: 'POST', url: `/api/projects/${id}/stage/start`, payload: {} });
      expect(startRes.statusCode).toBe(200);
      await waitForStage(id, 'PLAN_REVIEW');

      invalidatePlanUsageCache();
      const reviewRes = await app.inject({
        method: 'POST',
        url: `/api/projects/${id}/stage/review`,
        payload: { status: 'approved' },
      });
      expect(reviewRes.statusCode).toBe(200);
      const stateAfterReview = await loadState(id);
      expect(stateAfterReview?.currentStage).toBe('AGENT_DESIGN');
      expect(stateAfterReview?.currentStatus).toBe('pending');

      // Overwrite plan.md's frontmatter with a large estimate for exactly the
      // upcoming stage (AGENT_DESIGN), well over USAGE_LARGE_STAGE_ESTIMATE_TOKENS (150000).
      const planPath = paths.planMdPath(id, stateAfterReview!.currentLoopId);
      const raw = await fs.readFile(planPath, 'utf8');
      const { data, content } = readFrontmatterDoc<Record<string, unknown>>(raw);
      const updated = writeFrontmatterDoc(
        {
          ...data,
          stageEstimates: [
            { stage: 'AGENT_DESIGN', estimatedTokens: 200000, rationale: 'Large, multi-agent design expected.' },
          ],
        },
        content,
      );
      await fs.writeFile(planPath, updated, 'utf8');

      const historyBefore = await readHistory(id);

      invalidatePlanUsageCache();
      const blockedRes = await app.inject({
        method: 'POST',
        url: `/api/projects/${id}/stage/start`,
        payload: {},
      });
      expect(blockedRes.statusCode).toBe(409);
      const body = blockedRes.json();
      expect(body.error).toBe('high_usage_warning');
      expect(body.estimatedTokens).toBe(200000);
      expect(body.estimatedStage).toBe('AGENT_DESIGN');

      // No state change from the blocked attempt.
      expect((await loadState(id))?.currentStage).toBe('AGENT_DESIGN');
      expect((await loadState(id))?.currentStatus).toBe('pending');
      expect((await readHistory(id)).length).toBe(historyBefore.length);

      // acknowledgeRisks still gets past it, exactly like the plain high-usage case.
      invalidatePlanUsageCache();
      const okRes = await app.inject({
        method: 'POST',
        url: `/api/projects/${id}/stage/start`,
        payload: { acknowledgeRisks: true },
      });
      expect(okRes.statusCode).toBe(200);
      expect(okRes.json().currentStatus).toBe('running');

      await fs.rm(paths.projectDir(id), { recursive: true, force: true });
    });

    it('POST /:id/loops is unaffected: a fresh Planning start never looks up a stage estimate, so it passes through unchanged at this same 70% utilization', async () => {
      const id = 'test-usage-guard-moderate-loops-unaffected';
      await createProjectViaApi(app, id);

      expect(await loadState(id)).toBeNull();

      invalidatePlanUsageCache();
      const res = await app.inject({
        method: 'POST',
        url: `/api/projects/${id}/loops`,
        payload: { title: 'idea', ideaMarkdown: 'body' },
      });
      // 70% is below USAGE_HIGH_UTILIZATION_PCT (90) and /:id/loops never
      // resolves a per-stage estimate (there is no loop/plan yet to read one
      // from) — Planning itself has no self-estimate — so this must pass
      // exactly as it did before per-stage estimates existed.
      expect(res.statusCode).toBe(201);
      expect((await loadState(id))?.currentStage).toBe('PLANNING');
      expect((await loadState(id))?.currentStatus).toBe('pending');

      await fs.rm(paths.projectDir(id), { recursive: true, force: true });
    });
  });
});
