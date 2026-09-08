import fs from 'node:fs/promises';
import type { ModelInfo } from '@anthropic-ai/claude-agent-sdk';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server.js';
import type { QueryFn } from '../src/claude/client.js';
import { ClaudeClient } from '../src/claude/client.js';
import { invalidateModelCatalogCache, registerModelProbe } from '../src/claude/modelCatalog.js';
import type { ModelProbe } from '../src/claude/modelProbe.js';
import { SUBMIT_PLAN_MCP_NAME, SUBMIT_PLAN_TOOL } from '../src/claude/tools/submissionTools.js';
import { eventBus, type PipelineEvent } from '../src/events/bus.js';
import { setLoopModel } from '../src/orchestrator/loopModel.js';
import { loadState, registerStageHandler, startStage } from '../src/orchestrator/orchestrator.js';
import { readHistory } from '../src/orchestrator/pipelineStore.js';
import { PlanningStageHandler } from '../src/orchestrator/stages/planning.js';
import * as paths from '../src/projects/paths.js';
import { LOOP_MODEL_ALIASES, planSubmissionSchema } from '../src/projects/schemas.js';
import { callSdkTool, waitForStatus } from './testHelpers.js';

/**
 * orchestrator/modelValidation.ts as `startStage` actually reaches it
 * (idea-0046 / loop-0026): a loop's persisted model choice is refused when it
 * is structurally unreadable or definitely unavailable, and inherited silently
 * in every other case.
 *
 * Modeled on loopModel.integration.test.ts — a real Fastify server via
 * `app.inject`, a real `PlanningStageHandler`, and a fake `QueryFn` capturing
 * the SDK `options`, which is this suite's established seam for observing
 * `StageRunContext.model`. **No real `ModelProbe` is ever registered**: the
 * catalog is driven by a plain object with a `probe()` method, and the DI slot
 * is reset (`registerModelProbe(undefined as ...)`, the repoMap.test.ts
 * pattern) plus the catalog cache invalidated around every test, so nothing
 * here can spawn a CLI subprocess or leak a catalog between cases.
 *
 * Each scenario that actually starts a stage gets its own project id; the three
 * refusal cases deliberately share one, because a refusal is required to be a
 * clean no-op and therefore leaves the project reusable.
 */

const REFUSAL_PROJECT_ID = 'test-model-validation-refusal-app';
const ABSENT_PROJECT_ID = 'test-model-validation-absent-app';
const UNAVAILABLE_PROJECT_ID = 'test-model-validation-unavailable-app';
const SUPPORTED_PROJECT_ID = 'test-model-validation-supported-app';
const FAIL_OPEN_PROJECT_ID = 'test-model-validation-failopen-app';

const ALL_PROJECT_IDS = [
  REFUSAL_PROJECT_ID,
  ABSENT_PROJECT_ID,
  UNAVAILABLE_PROJECT_ID,
  SUPPORTED_PROJECT_ID,
  FAIL_OPEN_PROJECT_ID,
];

const LOOP_ID = 'loop-0001';

/** A model.json a human pasted something into and never finished. */
const SENTINEL = 'SENTINEL-SECRET-8f3a-DO-NOT-ECHO';

const SONNET_ONLY: ModelInfo[] = [
  {
    value: 'sonnet',
    resolvedModel: 'claude-sonnet-5',
    displayName: 'Sonnet',
    description: 'Balanced.',
  } as ModelInfo,
];

/** Registers a counting stand-in for ModelProbe; never spawns anything. */
function useFakeCatalog(rows: ModelInfo[]): void {
  registerModelProbe({ probe: async () => rows } as unknown as ModelProbe);
  invalidateModelCatalogCache();
}

/** Reset the DI slot — there is no unregisterModelProbe (no register* seam has one). */
function useNoCatalog(): void {
  registerModelProbe(undefined as unknown as ModelProbe);
  invalidateModelCatalogCache();
}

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

/** Records the SDK `options` and genuinely calls the real submit_plan tool. */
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

let app: FastifyInstance;

/** A project parked on PLANNING/pending with one loop and no model.json. */
async function projectOnPlanning(projectId: string, loopBodyExtra: Record<string, unknown> = {}) {
  const createRes = await app.inject({
    method: 'POST',
    url: '/api/projects',
    payload: { name: projectId, description: 'Model validation test project.', techStack: 'TypeScript' },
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
}

async function writeRawModelJson(projectId: string, contents: string): Promise<void> {
  await fs.mkdir(paths.loopDir(projectId, LOOP_ID), { recursive: true });
  await fs.writeFile(paths.loopModelPath(projectId, LOOP_ID), contents, 'utf8');
}

/** Starts PLANNING through the route with a capturing fake SDK, and waits it out. */
async function startPlanningAndCapture(projectId: string): Promise<any> {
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
  return captured.options;
}

beforeAll(async () => {
  // Scoped to this file's own projects — never the shared dataDir, since
  // vitest runs test files in parallel.
  for (const id of ALL_PROJECT_IDS) {
    await fs.rm(paths.projectDir(id), { recursive: true, force: true });
  }
  app = await buildServer();
  await app.ready();
});

afterAll(async () => {
  await app.close();
  useNoCatalog();
  for (const id of ALL_PROJECT_IDS) {
    await fs.rm(paths.projectDir(id), { recursive: true, force: true });
  }
});

beforeEach(() => {
  useNoCatalog();
});

afterEach(() => {
  useNoCatalog();
});

describe('startStage refuses an unreadable model.json', () => {
  beforeAll(async () => {
    await projectOnPlanning(REFUSAL_PROJECT_ID);
  });

  it('rejects with a 409 OrchestratorError naming the file and the accepted aliases', async () => {
    await writeRawModelJson(
      REFUSAL_PROJECT_ID,
      JSON.stringify({ model: 'not-a-real-model', updatedAt: new Date().toISOString(), updatedBy: 'human' }),
    );

    await expect(startStage(REFUSAL_PROJECT_ID, { maxConcurrent: 1 })).rejects.toMatchObject({
      name: 'OrchestratorError',
      statusCode: 409,
    });

    const err = await startStage(REFUSAL_PROJECT_ID, { maxConcurrent: 1 }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    const message = (err as Error).message;
    // The operator has to be told which file to fix and what may go in it.
    expect(message).toContain(`loops/${LOOP_ID}/model.json`);
    for (const alias of LOOP_MODEL_ALIASES) {
      expect(message).toContain(alias);
    }
  });

  it('surfaces as an HTTP 409 through POST /:id/stage/start', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/projects/${REFUSAL_PROJECT_ID}/stage/start`,
    });

    expect(res.statusCode).toBe(409);
    expect(res.json().message).toContain(`loops/${LOOP_ID}/model.json`);
  });

  it('mutates absolutely nothing on refusal', async () => {
    // THE invariant of this file. The check sits after every guard and before
    // saveState(running)/appendHistory/the stage_started publish, so a refusal
    // has to be a clean no-op — no status flip, no history row, no SSE event
    // and, above all, no spend. It is the assertion most likely to rot under a
    // later edit to startStage that moves the call site.
    const stateBefore = await loadState(REFUSAL_PROJECT_ID);
    expect(stateBefore?.currentStatus).toBe('pending');
    const historyBefore = await readHistory(REFUSAL_PROJECT_ID);
    const spendPath = paths.spendJsonPath(REFUSAL_PROJECT_ID);
    await expect(fs.access(spendPath)).rejects.toThrow();

    const seen: PipelineEvent[] = [];
    const unsubscribe = eventBus.subscribe(REFUSAL_PROJECT_ID, (e) => seen.push(e));
    try {
      const res = await app.inject({
        method: 'POST',
        url: `/api/projects/${REFUSAL_PROJECT_ID}/stage/start`,
      });
      expect(res.statusCode).toBe(409);
    } finally {
      unsubscribe();
    }

    const stateAfter = await loadState(REFUSAL_PROJECT_ID);
    expect(stateAfter?.currentStatus).toBe('pending');
    expect(stateAfter?.currentStage).toBe('PLANNING');
    expect(await readHistory(REFUSAL_PROJECT_ID)).toHaveLength(historyBefore.length);
    expect(seen.filter((e) => e.type === 'stage_started')).toEqual([]);
    expect(seen).toEqual([]);
    // Absent stays absent: nothing was billed for a stage that never ran.
    await expect(fs.access(spendPath)).rejects.toThrow();
  });

  it('refuses a truncated/garbage model.json without ever echoing its contents', async () => {
    await writeRawModelJson(REFUSAL_PROJECT_ID, `{ "model": "opus", "note": "${SENTINEL}`);

    const err = await startStage(REFUSAL_PROJECT_ID, { maxConcurrent: 1 }).catch((e: Error) => e);

    expect(err).toMatchObject({ name: 'OrchestratorError', statusCode: 409 });
    const message = (err as Error).message;
    expect(message).toContain(`loops/${LOOP_ID}/model.json`);
    // V8's own JSON.parse message embeds a snippet of the input; this message
    // ends up in an HTTP body and in logs, and model.json is a file a human
    // may have pasted anything into. describeParseFailure() strips it, and
    // this is the assertion that keeps it stripped.
    expect(message).not.toContain(SENTINEL);
    expect(message).toMatch(/not valid JSON/i);

    // Still a clean no-op.
    expect((await loadState(REFUSAL_PROJECT_ID))?.currentStatus).toBe('pending');
  });

  it('leaves the project startable again the moment the bad file is removed', async () => {
    // Proves the refusals above were about model.json and nothing else.
    await fs.rm(paths.loopModelPath(REFUSAL_PROJECT_ID, LOOP_ID), { force: true });

    const options = await startPlanningAndCapture(REFUSAL_PROJECT_ID);

    expect('model' in options).toBe(false);
  });
});

describe('an absent model.json is the ordinary case, never a refusal', () => {
  it('starts the stage with no explicit model at all', async () => {
    // The highest-consequence mistake this feature could make is conflating
    // absent with invalid: every loop that never picked a model has no
    // model.json, so treating absence as unreadable would refuse all of them.
    await projectOnPlanning(ABSENT_PROJECT_ID);
    await expect(fs.access(paths.loopModelPath(ABSENT_PROJECT_ID, LOOP_ID))).rejects.toThrow();

    const options = await startPlanningAndCapture(ABSENT_PROJECT_ID);

    expect(options).toBeDefined();
    // Genuinely absent, not `{ model: undefined }` — byte-identical SDK
    // options to before this feature existed.
    expect('model' in options).toBe(false);
    expect(Object.keys(options)).not.toContain('model');
  });
});

describe('availability is checked against the catalog', () => {
  it('refuses a model the catalog does not list, naming it and the alternatives', async () => {
    await projectOnPlanning(UNAVAILABLE_PROJECT_ID);
    // Picked while the account offered it; the catalog no longer does.
    await setLoopModel(UNAVAILABLE_PROJECT_ID, LOOP_ID, 'opus');
    useFakeCatalog(SONNET_ONLY);

    const err = await startStage(UNAVAILABLE_PROJECT_ID, { maxConcurrent: 1 }).catch((e: Error) => e);

    expect(err).toMatchObject({ name: 'OrchestratorError', statusCode: 409 });
    const message = (err as Error).message;
    expect(message).toContain('opus');
    expect(message).toContain('sonnet');
    expect(message).toContain(`loops/${LOOP_ID}/model.json`);

    // And, again, a clean no-op.
    expect((await loadState(UNAVAILABLE_PROJECT_ID))?.currentStatus).toBe('pending');
    await expect(fs.access(paths.spendJsonPath(UNAVAILABLE_PROJECT_ID))).rejects.toThrow();
  });

  it('starts on a model the catalog does list', async () => {
    useFakeCatalog(SONNET_ONLY);
    await projectOnPlanning(SUPPORTED_PROJECT_ID, { model: 'sonnet' });

    const options = await startPlanningAndCapture(SUPPORTED_PROJECT_ID);

    expect(options.model).toBe('sonnet');
  });

  it('fails OPEN: with no probe registered, an unlisted model starts exactly as before', async () => {
    // The rule this guards is a CLAUDE.md invariant: pipeline behaviour is
    // never gated on a probe. No probe (the whole test suite, `dev:stub`,
    // every seed script), MODEL_CATALOG_ENABLED=false, or a probe timeout all
    // report available:false -> `unknown` -> proceed. A refusal here would be
    // the exact inversion of that rule.
    useNoCatalog();
    await projectOnPlanning(FAIL_OPEN_PROJECT_ID);
    await setLoopModel(FAIL_OPEN_PROJECT_ID, LOOP_ID, 'opus');

    const options = await startPlanningAndCapture(FAIL_OPEN_PROJECT_ID);

    expect(options.model).toBe('opus');
  });
});
