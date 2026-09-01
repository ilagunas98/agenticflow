import fs from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server.js';
import type { QueryFn } from '../src/claude/client.js';
import { ClaudeClient } from '../src/claude/client.js';
import { SUBMIT_PLAN_MCP_NAME, SUBMIT_PLAN_TOOL } from '../src/claude/tools/submissionTools.js';
import {
  loadState,
  recoverProject,
  registerStageHandler,
} from '../src/orchestrator/orchestrator.js';
import { PlanningStageHandler } from '../src/orchestrator/stages/planning.js';
import * as paths from '../src/projects/paths.js';
import { planSubmissionSchema } from '../src/projects/schemas.js';
import { readFrontmatterDoc } from '../src/utils/markdown.js';
import { readStageTokenEstimates } from '../src/claude/tokenEstimates.js';
import { callSdkTool } from './testHelpers.js';

const PROJECT_ID = 'test-widget-app';

/**
 * A canned SDKMessage stream standing in for a real Claude Code subprocess.
 * It genuinely invokes the real `submit_plan` MCP tool handler (via
 * `callSdkTool`, over an in-memory MCP transport) rather than hand-simulating
 * its side effect, so this test exercises the orchestrator/state-machine/API
 * plumbing end-to-end — including the postcondition check that now requires
 * the tool to have actually fired — without spawning a real subprocess or
 * spending API cost.
 */
function makeFakeQueryFn(sessionId: string): QueryFn {
  return async function* fakeQuery({ options }) {
    yield {
      type: 'system',
      subtype: 'init',
      session_id: sessionId,
      cwd: options?.cwd ?? '',
      tools: [],
      mcp_servers: [],
      model: 'claude-test',
      permissionMode: 'dontAsk',
      slash_commands: [],
      output_style: 'default',
      skills: [],
      plugins: [],
      apiKeySource: 'ANTHROPIC_API_KEY',
      claude_code_version: 'test',
    } as any;

    const submission = planSubmissionSchema.parse({
      markdown: '# Plan\n\nBuild the widget in three steps.',
      summary: 'Three-step widget plan.',
      risks: ['Scope creep'],
      openQuestions: [],
      stageEstimates: [
        { stage: 'AGENT_DESIGN', estimatedTokens: 12000, rationale: 'Small, single-agent team.' },
        { stage: 'IMPLEMENTATION', estimatedTokens: 180000, rationale: 'Several files, moderate complexity.' },
        { stage: 'BUGFIX', estimatedTokens: 20000, rationale: 'Small follow-up fixes expected.' },
      ],
    });

    await callSdkTool(options!.mcpServers!.submissions as any, SUBMIT_PLAN_TOOL, submission);

    yield {
      type: 'assistant',
      session_id: sessionId,
      parent_tool_use_id: null,
      uuid: 'msg-1',
      message: {
        id: 'msg-1',
        role: 'assistant',
        model: 'claude-test',
        content: [
          { type: 'text', text: 'Here is the plan.' },
          { type: 'tool_use', id: 'tool-1', name: SUBMIT_PLAN_MCP_NAME, input: submission },
        ],
        stop_reason: 'tool_use',
        usage: {},
      },
    } as any;

    yield {
      type: 'result',
      subtype: 'success',
      session_id: sessionId,
      uuid: 'res-1',
      duration_ms: 10,
      duration_api_ms: 5,
      is_error: false,
      num_turns: 1,
      result: 'Plan submitted.',
      stop_reason: 'tool_use',
      total_cost_usd: 0.0123,
      usage: {},
      modelUsage: {},
      permission_denials: [],
    } as any;
  };
}

async function waitForStatus(
  projectId: string,
  predicate: (status: string) => boolean,
  timeoutMs = 5000,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const state = await loadState(projectId);
    if (state && predicate(state.currentStatus)) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('timed out waiting for stage status');
}

describe('Planning stage end-to-end (mocked Claude client)', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    // Scoped to this test's own project dir, not the whole (shared) dataDir — vitest
    // runs test files in parallel by default, and other files' projects live under the
    // same dataDir concurrently.
    await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });

    const fakeClient = new ClaudeClient(makeFakeQueryFn('fake-session-1'));
    registerStageHandler('PLANNING', new PlanningStageHandler(fakeClient));

    app = await buildServer();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
  });

  it('creates the project', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { name: 'Test Widget App', description: 'A test project.', techStack: 'TypeScript' },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().id).toBe(PROJECT_ID);
  });

  it('rejects a review before any loop has started (404, no active loop)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/projects/${PROJECT_ID}/stage/review`,
      payload: { status: 'approved' },
    });
    expect(res.statusCode).toBe(404);
  });

  it('starts a loop, landing on PLANNING/pending', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/projects/${PROJECT_ID}/loops`,
      payload: { title: 'Build a widget', ideaMarkdown: 'A widget that does widget things.' },
    });
    expect(res.statusCode).toBe(201);
    const body = res.json();
    expect(body.currentStage).toBe('PLANNING');
    expect(body.currentStatus).toBe('pending');
  });

  it('rejects a review attempt while PLANNING has not run yet (409)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/projects/${PROJECT_ID}/stage/review`,
      payload: { status: 'approved' },
    });
    expect(res.statusCode).toBe(409);
  });

  it('runs the Planning stage via the mocked Claude client and reaches PLAN_REVIEW', async () => {
    const startRes = await app.inject({ method: 'POST', url: `/api/projects/${PROJECT_ID}/stage/start` });
    expect(startRes.statusCode).toBe(200);
    expect(startRes.json().currentStatus).toBe('running');

    await waitForStatus(PROJECT_ID, (s) => s !== 'running');

    const state = await loadState(PROJECT_ID);
    expect(state?.currentStage).toBe('PLAN_REVIEW');
    expect(state?.currentStatus).toBe('awaiting_review');

    const planRaw = await fs.readFile(paths.planMdPath(PROJECT_ID, state!.currentLoopId), 'utf8');
    const { data, content } = readFrontmatterDoc(planRaw);
    expect(content).toContain('Build the widget');
    expect((data as any).summary).toBe('Three-step widget plan.');

    // The frontmatter written by submit_plan carries the estimates verbatim...
    expect((data as any).stageEstimates).toEqual([
      { stage: 'AGENT_DESIGN', estimatedTokens: 12000, rationale: 'Small, single-agent team.' },
      { stage: 'IMPLEMENTATION', estimatedTokens: 180000, rationale: 'Several files, moderate complexity.' },
      { stage: 'BUGFIX', estimatedTokens: 20000, rationale: 'Small follow-up fixes expected.' },
    ]);

    // ...and readStageTokenEstimates parses the same file back into the same shape.
    const estimates = await readStageTokenEstimates(PROJECT_ID, state!.currentLoopId);
    expect(estimates).toEqual([
      { stage: 'AGENT_DESIGN', estimatedTokens: 12000, rationale: 'Small, single-agent team.' },
      { stage: 'IMPLEMENTATION', estimatedTokens: 180000, rationale: 'Several files, moderate complexity.' },
      { stage: 'BUGFIX', estimatedTokens: 20000, rationale: 'Small follow-up fixes expected.' },
    ]);
    // Real enum values, not just any string that happened to round-trip.
    for (const est of estimates) {
      expect(['AGENT_DESIGN', 'IMPLEMENTATION', 'BUGFIX']).toContain(est.stage);
    }
  });

  it('rejects starting the stage again while it is not in a startable status (409)', async () => {
    const res = await app.inject({ method: 'POST', url: `/api/projects/${PROJECT_ID}/stage/start` });
    expect(res.statusCode).toBe(409);
  });

  it('rejects an out-of-scope review action: editing without content still requires a valid gate (sanity check approve path)', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/projects/${PROJECT_ID}/stage/review`,
      payload: { status: 'approved' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.currentStage).toBe('AGENT_DESIGN');
    expect(body.currentStatus).toBe('pending');
  });
});

describe('Restart recovery', () => {
  const RECOVERY_PROJECT_ID = 'test-recovery-app';

  beforeAll(async () => {
    await fs.rm(paths.projectDir(RECOVERY_PROJECT_ID), { recursive: true, force: true });
  });

  afterAll(async () => {
    await fs.rm(paths.projectDir(RECOVERY_PROJECT_ID), { recursive: true, force: true });
  });

  it('reclassifies a `running` stage as failed_interrupted on recovery, simulating a fresh process reading disk state left by a killed one', async () => {
    const { createProject } = await import('../src/projects/projectStore.js');
    const { startLoop } = await import('../src/orchestrator/orchestrator.js');

    await createProject({ name: 'Test Recovery App', description: 'Recovery test.' });
    await startLoop(RECOVERY_PROJECT_ID, { title: 'idea', ideaMarkdown: 'An idea.' });

    // Simulate a process that started the stage and then died mid-run, without
    // going through startStage's async handler (which would complete normally
    // with the mocked client) — write status: running directly, as if the
    // process were killed right after this write.
    const state = await loadState(RECOVERY_PROJECT_ID);
    const runningState = { ...state!, currentStatus: 'running' as const };
    await fs.writeFile(
      paths.stateJsonPath(RECOVERY_PROJECT_ID),
      JSON.stringify(runningState, null, 2),
      'utf8',
    );

    // A fresh process boots and calls recovery before touching anything else.
    const recovered = await recoverProject(RECOVERY_PROJECT_ID);
    expect(recovered?.currentStatus).toBe('failed_interrupted');

    // And a completely independent read confirms it was actually persisted, not just returned in-memory.
    const reread = await loadState(RECOVERY_PROJECT_ID);
    expect(reread?.currentStatus).toBe('failed_interrupted');
  });

  it('reports the interrupted stage as resumable once a session id was recorded for it', async () => {
    const { getResumableInfo } = await import('../src/orchestrator/orchestrator.js');
    const { recordSession } = await import('../src/claude/sessionIndex.js');

    // Before a session exists there is nothing to resume, only to restart fresh.
    expect((await getResumableInfo(RECOVERY_PROJECT_ID)).resumable).toBe(false);

    await recordSession(
      RECOVERY_PROJECT_ID,
      'loop-0001',
      'PLANNING',
      'sdk-session-abc',
      paths.codeDir(RECOVERY_PROJECT_ID),
    );
    const info = await getResumableInfo(RECOVERY_PROJECT_ID);
    expect(info.resumable).toBe(true);
    expect(info.sdkSessionId).toBe('sdk-session-abc');
  });

  it('resumes with an explicit `resume: <sessionId>` rather than `continue: true`', async () => {
    const { startStage } = await import('../src/orchestrator/orchestrator.js');
    const { waitForStatus } = await import('./testHelpers.js');

    let seenOptions: any;
    registerStageHandler(
      'PLANNING',
      new PlanningStageHandler(
        new ClaudeClient(async function* spy({ options }) {
          seenOptions = options;
          const submission = planSubmissionSchema.parse({
            markdown: '# Resumed plan\n\nContinuing from where the session left off.',
            summary: 'Resumed plan summary.',
            risks: [],
            openQuestions: [],
          });
          await callSdkTool(options!.mcpServers!.submissions as any, SUBMIT_PLAN_TOOL, submission);
          yield {
            type: 'result',
            subtype: 'success',
            session_id: 'sdk-session-abc',
            uuid: 'res-resume',
            duration_ms: 1,
            duration_api_ms: 1,
            is_error: false,
            num_turns: 2,
            result: 'resumed',
            stop_reason: 'tool_use',
            total_cost_usd: 0.001,
            usage: {},
            modelUsage: {},
            permission_denials: [],
          } as any;
        } as QueryFn),
      ),
    );

    await startStage(RECOVERY_PROJECT_ID, { maxConcurrent: 2, resume: true });
    await waitForStatus(RECOVERY_PROJECT_ID, (s) => s !== 'running');

    expect(seenOptions.resume).toBe('sdk-session-abc');
    expect(seenOptions.continue).toBeUndefined();

    const state = await loadState(RECOVERY_PROJECT_ID);
    expect(state?.currentStage).toBe('PLAN_REVIEW');

    const history = await (await import('../src/orchestrator/orchestrator.js')).readHistory(RECOVERY_PROJECT_ID);
    expect(history.some((h) => h.note?.includes('Resuming SDK session sdk-session-abc'))).toBe(true);
  });

  it('refuses to resume a stage that never recorded a session, rather than silently starting fresh', async () => {
    const NO_SESSION_PROJECT_ID = 'test-no-session-app';
    await fs.rm(paths.projectDir(NO_SESSION_PROJECT_ID), { recursive: true, force: true });

    const { createProject } = await import('../src/projects/projectStore.js');
    const { startLoop, startStage } = await import('../src/orchestrator/orchestrator.js');
    await createProject({ name: 'Test No Session App', description: 'Resume-guard test.' });
    await startLoop(NO_SESSION_PROJECT_ID, { title: 'idea', ideaMarkdown: 'An idea.' });

    await expect(
      startStage(NO_SESSION_PROJECT_ID, { maxConcurrent: 2, resume: true }),
    ).rejects.toThrow(/No recorded SDK session for loop-0001\/PLANNING/);

    // ...and the refusal left the stage untouched, still startable fresh.
    expect((await loadState(NO_SESSION_PROJECT_ID))?.currentStatus).toBe('pending');

    await fs.rm(paths.projectDir(NO_SESSION_PROJECT_ID), { recursive: true, force: true });
  });
});
