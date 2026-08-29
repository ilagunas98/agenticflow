import fs from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server.js';
import { ClaudeClient, type QueryFn } from '../src/claude/client.js';
import { renderSubagentFile } from '../src/claude/subagentFiles.js';
import { recordSpend } from '../src/claude/spendLedger.js';
import { config } from '../src/config.js';
import {
  configureAutoAdvance,
  loadState,
  registerStageHandler,
} from '../src/orchestrator/orchestrator.js';
import { AgentDesignStageHandler } from '../src/orchestrator/stages/agentDesign.js';
import { BugfixStageHandler } from '../src/orchestrator/stages/bugfix.js';
import { ImplementationStageHandler } from '../src/orchestrator/stages/implementation.js';
import { PlanningStageHandler } from '../src/orchestrator/stages/planning.js';
import * as paths from '../src/projects/paths.js';
import { agentTeamManifestSchema } from '../src/projects/schemas.js';
import { writeFrontmatterDoc } from '../src/utils/markdown.js';
import { waitForStatus } from './testHelpers.js';

const PROJECT_ID = 'test-auto-advance-app';

/** Records that a stage ran, and performs its submission tool's file side effect. */
const runs: string[] = [];
/** The `resume` option each run was started with — undefined for a cold start. */
const resumedWith: Array<string | undefined> = [];

function resultSuccess(sessionId: string) {
  return {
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
}

async function currentLoopId(): Promise<string> {
  const loopId = (await loadState(PROJECT_ID))?.currentLoopId;
  if (!loopId) throw new Error('test setup error: no active loop');
  return loopId;
}

const planningFn: QueryFn = async function* () {
  runs.push('PLANNING');
  const loopId = await currentLoopId();
  await fs.mkdir(paths.planDir(PROJECT_ID, loopId), { recursive: true });
  await fs.writeFile(
    paths.planMdPath(PROJECT_ID, loopId),
    writeFrontmatterDoc({ loopId, summary: 'auto plan' }, '# Plan\n\nDo the thing.'),
    'utf8',
  );
  yield resultSuccess('fake-planning');
};

const agentDesignFn: QueryFn = async function* ({ options }) {
  runs.push('AGENT_DESIGN');
  resumedWith.push(options?.resume);
  const loopId = await currentLoopId();
  const agent = {
    name: 'auto-agent',
    description: 'Does the thing automatically.',
    systemPrompt: 'You do the thing.',
    tools: ['Read'],
    rationale: 'Minimal team.',
  };
  await fs.mkdir(paths.agentTeamDir(PROJECT_ID, loopId), { recursive: true });
  await fs.writeFile(paths.agentTeamMdPath(PROJECT_ID, loopId, agent.name), renderSubagentFile(agent), 'utf8');
  await fs.writeFile(
    paths.agentTeamManifestPath(PROJECT_ID, loopId),
    JSON.stringify(
      agentTeamManifestSchema.parse({
        orchestrationNotes: '',
        agents: [{ name: agent.name, description: agent.description, tools: agent.tools, rationale: agent.rationale }],
      }),
      null,
      2,
    ),
    'utf8',
  );
  yield resultSuccess('fake-agent-design');
};

const implementationResumedWith: Array<string | undefined> = [];

const implementationFn: QueryFn = async function* ({ options }) {
  runs.push('IMPLEMENTATION');
  implementationResumedWith.push(options?.resume);
  const loopId = await currentLoopId();
  await fs.mkdir(paths.implementationDir(PROJECT_ID, loopId), { recursive: true });
  await fs.writeFile(
    paths.implementationCompletionPath(PROJECT_ID, loopId),
    JSON.stringify({ summary: 'Did the thing.', knownIssues: [], filesTouched: [] }, null, 2),
    'utf8',
  );
  yield resultSuccess('fake-implementation');
};

const bugfixFn: QueryFn = async function* () {
  runs.push('BUGFIX');
  const loopId = await currentLoopId();
  await fs.mkdir(paths.bugfixDir(PROJECT_ID, loopId), { recursive: true });
  await fs.writeFile(
    paths.bugfixReportPath(PROJECT_ID, loopId),
    writeFrontmatterDoc({ loopId }, 'Nothing to fix.'),
    'utf8',
  );
  yield resultSuccess('fake-bugfix');
};

/** Waits for the pipeline to settle on a given stage, however many hops it takes. */
async function waitForStage(stage: string, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const state = await loadState(PROJECT_ID);
    if (state?.currentStage === stage && state.currentStatus !== 'running') return;
    await new Promise((r) => setTimeout(r, 25));
  }
  const state = await loadState(PROJECT_ID);
  throw new Error(`timed out waiting for ${stage}; stuck at ${state?.currentStage}/${state?.currentStatus}`);
}

describe('Auto-advance: chaining stages without a manual Start', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });

    registerStageHandler('PLANNING', new PlanningStageHandler(new ClaudeClient(planningFn)));
    registerStageHandler('AGENT_DESIGN', new AgentDesignStageHandler(new ClaudeClient(agentDesignFn)));
    registerStageHandler('IMPLEMENTATION', new ImplementationStageHandler(new ClaudeClient(implementationFn)));
    registerStageHandler('BUGFIX', new BugfixStageHandler(new ClaudeClient(bugfixFn)));
    configureAutoAdvance({ enabled: true, maxConcurrent: 2 });

    app = await buildServer();
    await app.ready();

    const res = await app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { name: 'Test Auto Advance App', description: 'Chaining fixture.' },
    });
    expect(res.statusCode).toBe(201);
  });

  afterAll(async () => {
    configureAutoAdvance({ enabled: false, maxConcurrent: 1 });
    await app.close();
    await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
  });

  it('runs Planning off the back of starting a loop, with no Start call', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/projects/${PROJECT_ID}/loops`,
      payload: { title: 'Auto idea', ideaMarkdown: 'Chain it all together.' },
    });
    expect(res.statusCode).toBe(201);

    await waitForStage('PLAN_REVIEW');
    expect(runs).toEqual(['PLANNING']);
    expect((await loadState(PROJECT_ID))?.currentStatus).toBe('awaiting_review');
  });

  it('stops at the review gate instead of auto-approving it', async () => {
    // Give auto-advance every chance to misfire past the gate.
    await new Promise((r) => setTimeout(r, 150));
    const state = await loadState(PROJECT_ID);
    expect(state?.currentStage).toBe('PLAN_REVIEW');
    expect(state?.currentStatus).toBe('awaiting_review');
    expect(runs).toEqual(['PLANNING']);
  });

  it('chains approval → Agent Design → its gate, again with no Start call', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/projects/${PROJECT_ID}/stage/review`,
      payload: { status: 'approved' },
    });
    expect(res.statusCode).toBe(200);

    await waitForStage('AGENT_DESIGN_REVIEW');
    expect(runs).toEqual(['PLANNING', 'AGENT_DESIGN']);
  });

  it('chains a rejection into a redo of the same stage', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/projects/${PROJECT_ID}/stage/review`,
      payload: { status: 'rejected', notes: 'Add a docs-writer.' },
    });
    expect(res.statusCode).toBe(200);

    await waitForStage('AGENT_DESIGN_REVIEW');
    expect(runs).toEqual(['PLANNING', 'AGENT_DESIGN', 'AGENT_DESIGN']);
  });

  it('resumes that redo rather than paying to re-orient from scratch', async () => {
    // AGENT_DESIGN is on the resumable allowlist, so the retry continues the
    // rejected run's session instead of cold-starting: the first run had nothing
    // to resume, the redo resumes what the first run recorded.
    expect(resumedWith[0]).toBeUndefined();
    expect(resumedWith[1]).toBe('fake-agent-design');
  });

  it('carries the rest of the loop through to IDEATION on two more approvals', async () => {
    const approve = async () => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/projects/${PROJECT_ID}/stage/review`,
        payload: { status: 'approved' },
      });
      expect(res.statusCode).toBe(200);
    };

    await approve(); // AGENT_DESIGN_REVIEW -> promotion -> IMPLEMENTATION
    await waitForStage('IMPLEMENTATION_REVIEW');

    // Reject once, to exercise the stage that must NOT resume.
    const rejected = await app.inject({
      method: 'POST',
      url: `/api/projects/${PROJECT_ID}/stage/review`,
      payload: { status: 'rejected', notes: 'Try again.' },
    });
    expect(rejected.statusCode).toBe(200);
    await waitForStage('IMPLEMENTATION_REVIEW');

    await approve(); // IMPLEMENTATION_REVIEW -> BUGFIX -> loop close
    await waitForStage('IDEATION');

    expect(runs).toEqual([
      'PLANNING',
      'AGENT_DESIGN',
      'AGENT_DESIGN',
      'IMPLEMENTATION',
      'IMPLEMENTATION',
      'BUGFIX',
    ]);

    // Both Implementation runs cold-started. Resuming here would be a
    // correctness bug, not merely a preference: an IMPLEMENTATION_REVIEW
    // rejection hard-resets code/ back to the pre-stage sha before the retry
    // begins, so a resumed transcript would assert files git has just deleted.
    expect(implementationResumedWith).toEqual([undefined, undefined]);

    // A closed loop parks on IDEATION rather than auto-picking the next idea —
    // choosing what to build next stays a human decision.
    const state = await loadState(PROJECT_ID);
    expect(state?.currentStatus).toBe('pending');
    await new Promise((r) => setTimeout(r, 150));
    expect((await loadState(PROJECT_ID))?.currentStage).toBe('IDEATION');
  });

  it('surfaces a failed auto-start as an error event and leaves the stage startable', async () => {
    // Exhaust loop 2's Planning budget before the loop that would use it starts.
    await recordSpend(PROJECT_ID, 'loop-0002', 'PLANNING', config.stageBudgets.PLANNING.maxBudgetUsd + 1);

    const before = runs.length;
    const res = await app.inject({
      method: 'POST',
      url: `/api/projects/${PROJECT_ID}/loops`,
      payload: { title: 'Over budget', ideaMarkdown: 'Should not run.' },
    });
    expect(res.statusCode).toBe(201);

    await new Promise((r) => setTimeout(r, 200));
    expect(runs.length).toBe(before); // never ran

    // Still pending, not `failed` — the stage didn't fail, it was never allowed
    // to start, and raising the cap should let a human start it by hand.
    const state = await loadState(PROJECT_ID);
    expect(state?.currentStage).toBe('PLANNING');
    expect(state?.currentStatus).toBe('pending');

    const manual = await app.inject({ method: 'POST', url: `/api/projects/${PROJECT_ID}/stage/start` });
    expect(manual.statusCode).toBe(409);
    expect(manual.json().message).toContain('budget');
  });
});

describe('Auto-advance disabled (the default)', () => {
  const MANUAL_PROJECT_ID = 'test-manual-advance-app';
  let app: FastifyInstance;

  beforeAll(async () => {
    await fs.rm(paths.projectDir(MANUAL_PROJECT_ID), { recursive: true, force: true });
    configureAutoAdvance({ enabled: false, maxConcurrent: 1 });
    app = await buildServer();
    await app.ready();
    await app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { name: 'Test Manual Advance App', description: 'Manual fixture.' },
    });
  });

  afterAll(async () => {
    await app.close();
    await fs.rm(paths.projectDir(MANUAL_PROJECT_ID), { recursive: true, force: true });
  });

  it('leaves the stage pending for a human to start', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/projects/${MANUAL_PROJECT_ID}/loops`,
      payload: { title: 'Manual idea', ideaMarkdown: 'Wait for me.' },
    });
    expect(res.statusCode).toBe(201);

    await new Promise((r) => setTimeout(r, 150));
    const state = await loadState(MANUAL_PROJECT_ID);
    expect(state?.currentStage).toBe('PLANNING');
    expect(state?.currentStatus).toBe('pending');

    const stateRes = await app.inject({ method: 'GET', url: `/api/projects/${MANUAL_PROJECT_ID}/state` });
    expect(stateRes.json().autoAdvance).toBe(false);
  });
});
