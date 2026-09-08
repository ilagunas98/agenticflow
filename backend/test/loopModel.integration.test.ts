import fs from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server.js';
import type { QueryFn } from '../src/claude/client.js';
import { ClaudeClient } from '../src/claude/client.js';
import { SUBMIT_PLAN_MCP_NAME, SUBMIT_PLAN_TOOL } from '../src/claude/tools/submissionTools.js';
import { getLoopModel } from '../src/orchestrator/loopModel.js';
import { finalizeLoop } from '../src/orchestrator/loopLifecycle.js';
import { loadState, registerStageHandler } from '../src/orchestrator/orchestrator.js';
import { PlanningStageHandler } from '../src/orchestrator/stages/planning.js';
import * as paths from '../src/projects/paths.js';
import { planSubmissionSchema } from '../src/projects/schemas.js';
import { callSdkTool, waitForStatus } from './testHelpers.js';

/**
 * End-to-end coverage for the per-loop model picker (idea-0042 / loop-0025):
 * schema -> route -> loopLifecycle.startLoop -> model.json -> orchestrator.
 * startStage -> StageRunContext.model -> stage handler -> SDK options.
 *
 * Modeled directly on planning.integration.test.ts: a real Fastify server via
 * `app.inject`, a real `PlanningStageHandler`, and a fake `QueryFn` standing
 * in for the Claude Agent SDK subprocess so nothing here spawns a real one.
 * Each scenario below gets its own project id (isolated under this file's own
 * DATA_DIR entries), since starting a second loop on the same project
 * requires the first to close back out to IDEATION.
 */

function systemInit(sessionId: string, cwd: string) {
  return {
    type: 'system',
    subtype: 'init',
    session_id: sessionId,
    cwd,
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
}

function resultSuccess(sessionId: string) {
  return {
    type: 'result',
    subtype: 'success',
    session_id: sessionId,
    uuid: `res-${sessionId}`,
    duration_ms: 10,
    duration_api_ms: 5,
    is_error: false,
    num_turns: 1,
    result: 'Plan submitted.',
    stop_reason: 'tool_use',
    total_cost_usd: 0.01,
    usage: {},
    modelUsage: {},
    permission_denials: [],
  } as any;
}

/**
 * A canned SDKMessage stream that records the `options` it was invoked with
 * (into the `captured` box) and genuinely calls the real `submit_plan` MCP
 * tool so the Planning stage's postcondition check passes and the pipeline
 * actually advances to PLAN_REVIEW.
 */
function makeCapturingPlanningQueryFn(sessionId: string, captured: { options?: any }): QueryFn {
  return async function* fakeQuery({ options }) {
    captured.options = options;
    yield systemInit(sessionId, options?.cwd ?? '');

    const submission = planSubmissionSchema.parse({
      markdown: '# Plan\n\nA one-step plan.',
      summary: 'One-step plan.',
      risks: [],
      openQuestions: [],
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

    yield resultSuccess(sessionId);
  };
}

async function runOneScenario(opts: {
  projectId: string;
  app: FastifyInstance;
  loopBodyExtra: Record<string, unknown>;
  expectedStateModel: string;
}): Promise<{ capturedOptions: any }> {
  const { projectId, app, loopBodyExtra, expectedStateModel } = opts;

  const createRes = await app.inject({
    method: 'POST',
    url: '/api/projects',
    payload: { name: projectId, description: 'Loop model picker test project.', techStack: 'TypeScript' },
  });
  expect(createRes.statusCode).toBe(201);

  const loopRes = await app.inject({
    method: 'POST',
    url: `/api/projects/${projectId}/loops`,
    payload: { title: 'Do a thing', ideaMarkdown: 'Do a small thing.', ...loopBodyExtra },
  });
  expect(loopRes.statusCode).toBe(201);
  expect(loopRes.json().currentStage).toBe('PLANNING');
  expect(loopRes.json().currentStatus).toBe('pending');

  const stateRes = await app.inject({ method: 'GET', url: `/api/projects/${projectId}/state` });
  expect(stateRes.statusCode).toBe(200);
  expect(stateRes.json().model).toBe(expectedStateModel);

  const captured: { options?: any } = {};
  registerStageHandler(
    'PLANNING',
    new PlanningStageHandler(new ClaudeClient(makeCapturingPlanningQueryFn(`fake-${projectId}`, captured))),
  );

  const startRes = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/stage/start` });
  expect(startRes.statusCode).toBe(200);
  await waitForStatus(projectId, (s) => s !== 'running');

  const state = await loadState(projectId);
  expect(state?.currentStage).toBe('PLAN_REVIEW');

  return { capturedOptions: captured.options };
}

describe('Per-loop model picker end-to-end (mocked Claude client)', () => {
  const OPUS_PROJECT_ID = 'test-loop-model-opus-app';
  const NO_MODEL_PROJECT_ID = 'test-loop-model-none-app';
  const INHERIT_PROJECT_ID = 'test-loop-model-inherit-app';

  let app: FastifyInstance;

  beforeAll(async () => {
    // Scoped to this test file's own projects, not the whole shared dataDir —
    // vitest runs test files in parallel by default.
    for (const id of [OPUS_PROJECT_ID, NO_MODEL_PROJECT_ID, INHERIT_PROJECT_ID]) {
      await fs.rm(paths.projectDir(id), { recursive: true, force: true });
    }

    app = await buildServer();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    for (const id of [OPUS_PROJECT_ID, NO_MODEL_PROJECT_ID, INHERIT_PROJECT_ID]) {
      await fs.rm(paths.projectDir(id), { recursive: true, force: true });
    }
  });

  it('starting a loop with model: "opus" plumbs it all the way to the SDK options', async () => {
    const { capturedOptions } = await runOneScenario({
      projectId: OPUS_PROJECT_ID,
      app,
      loopBodyExtra: { model: 'opus' },
      expectedStateModel: 'opus',
    });

    expect(capturedOptions).toBeDefined();
    expect('model' in capturedOptions).toBe(true);
    expect(capturedOptions.model).toBe('opus');
  });

  it('carries the chosen model through to loop.json when the loop is finalized', async () => {
    const loopId = 'loop-0001';
    const summary = await finalizeLoop(OPUS_PROJECT_ID, loopId);
    expect(summary.model).toBe('opus');

    const raw = await fs.readFile(paths.loopSummaryPath(OPUS_PROJECT_ID, loopId), 'utf8');
    const parsed = JSON.parse(raw);
    expect(parsed.model).toBe('opus');
  });

  it('starting a loop with no model field at all reports "inherit" and never sets options.model (no-regression case)', async () => {
    const { capturedOptions } = await runOneScenario({
      projectId: NO_MODEL_PROJECT_ID,
      app,
      loopBodyExtra: {},
      expectedStateModel: 'inherit',
    });

    expect(capturedOptions).toBeDefined();
    // The most important assertion in this file: an ordinary loop that never
    // picked a model must produce byte-identical SDK options to before this
    // feature existed — the `model` key must be genuinely absent, not merely
    // `undefined`, since `'model' in options` and `Object.keys` both see an
    // explicit `{ model: undefined }` differently from a truly-omitted key.
    expect('model' in capturedOptions).toBe(false);
    expect(Object.keys(capturedOptions)).not.toContain('model');
    expect(capturedOptions.model).toBeUndefined();
  });

  it('omits the model field from loop.json entirely when no model was ever set for the loop', async () => {
    const loopId = 'loop-0001';
    const summary = await finalizeLoop(NO_MODEL_PROJECT_ID, loopId);
    expect(summary.model).toBeUndefined();
    expect('model' in summary).toBe(false);

    const raw = await fs.readFile(paths.loopSummaryPath(NO_MODEL_PROJECT_ID, loopId), 'utf8');
    const parsed = JSON.parse(raw);
    // Not `"model": null`/`undefined` serialized, just genuinely absent —
    // JSON.stringify drops object keys whose value is `undefined`, and the
    // implementation additionally never sets the key at all in that case.
    expect('model' in parsed).toBe(false);
    expect(Object.keys(parsed)).not.toContain('model');
  });

  it('starting a loop with model: "inherit" explicitly behaves exactly like omitting it (no-regression case)', async () => {
    const { capturedOptions } = await runOneScenario({
      projectId: INHERIT_PROJECT_ID,
      app,
      loopBodyExtra: { model: 'inherit' },
      expectedStateModel: 'inherit',
    });

    expect(capturedOptions).toBeDefined();
    expect('model' in capturedOptions).toBe(false);
    expect(Object.keys(capturedOptions)).not.toContain('model');
    expect(capturedOptions.model).toBeUndefined();
  });
});

describe('getLoopModel fails closed to undefined (mirrors isAutonomousMode)', () => {
  const PROJECT_ID = 'test-loop-model-failclosed-app';

  beforeAll(async () => {
    await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
  });

  afterAll(async () => {
    await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
  });

  it('returns undefined when loops/<loopId>/model.json does not exist at all', async () => {
    const loopId = 'loop-0001';
    // No project.json, no loop dir, nothing on disk under this project id.
    await expect(getLoopModel(PROJECT_ID, loopId)).resolves.toBeUndefined();
  });

  it('returns undefined (never throws) when model.json exists but is malformed', async () => {
    const loopId = 'loop-0002';
    const modelPath = paths.loopModelPath(PROJECT_ID, loopId);
    await fs.mkdir(paths.loopDir(PROJECT_ID, loopId), { recursive: true });

    // Not even valid JSON.
    await fs.writeFile(modelPath, '{ this is not valid json', 'utf8');
    await expect(getLoopModel(PROJECT_ID, loopId)).resolves.toBeUndefined();

    // Valid JSON, but fails schema validation (bad enum value / missing fields).
    await fs.writeFile(modelPath, JSON.stringify({ model: 'not-a-real-model' }), 'utf8');
    await expect(getLoopModel(PROJECT_ID, loopId)).resolves.toBeUndefined();
  });

  it('returns undefined when loopId itself is missing/undefined/null', async () => {
    await expect(getLoopModel(PROJECT_ID, undefined)).resolves.toBeUndefined();
    await expect(getLoopModel(PROJECT_ID, null)).resolves.toBeUndefined();
    await expect(getLoopModel(PROJECT_ID, '')).resolves.toBeUndefined();
  });
});
