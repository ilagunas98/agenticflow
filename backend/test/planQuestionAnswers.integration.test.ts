import fs from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server.js';
import type { QueryFn } from '../src/claude/client.js';
import { ClaudeClient } from '../src/claude/client.js';
import { SUBMIT_PLAN_MCP_NAME, SUBMIT_PLAN_TOOL } from '../src/claude/tools/submissionTools.js';
import { loadState, registerStageHandler } from '../src/orchestrator/orchestrator.js';
import { PlanningStageHandler } from '../src/orchestrator/stages/planning.js';
import * as paths from '../src/projects/paths.js';
import { planSubmissionSchema, type ReviewDecision } from '../src/projects/schemas.js';
import { readFrontmatterDoc, writeFrontmatterDoc } from '../src/utils/markdown.js';
import { callSdkTool, waitForStatus } from './testHelpers.js';

/**
 * Structured `openQuestions` a fake `submit_plan` call submits, and the
 * corresponding reviewer answers a test posts back through `/stage/review`.
 */
const STRUCTURED_OPEN_QUESTIONS = [
  { question: 'Which database should this use?', options: ['Postgres', 'SQLite'] },
  { question: 'What should the rate limit be?', options: [] as string[] },
];

const QUESTION_ANSWERS = [
  { question: 'Which database should this use?', answer: 'Postgres' },
  { question: 'What should the rate limit be?', answer: '100 requests/minute' },
];

/** A fake SDKMessage stream that genuinely invokes submit_plan with structured openQuestions. */
function makeFakeQueryFn(sessionId: string, markdown: string): QueryFn {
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
      markdown,
      summary: 'A plan with structured open questions.',
      risks: [],
      openQuestions: STRUCTURED_OPEN_QUESTIONS,
      stageEstimates: [],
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
        content: [{ type: 'tool_use', id: 'tool-1', name: SUBMIT_PLAN_MCP_NAME, input: submission }],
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
      total_cost_usd: 0.01,
      usage: {},
      modelUsage: {},
      permission_denials: [],
    } as any;
  };
}

/** Runs Planning (via the fake client) for a fresh project, landing on PLAN_REVIEW/awaiting_review. */
async function runPlanningToReview(
  app: FastifyInstance,
  projectId: string,
  markdown: string,
): Promise<string> {
  await fs.rm(paths.projectDir(projectId), { recursive: true, force: true });

  registerStageHandler('PLANNING', new PlanningStageHandler(new ClaudeClient(makeFakeQueryFn(`sess-${projectId}`, markdown))));

  const createRes = await app.inject({
    method: 'POST',
    url: '/api/projects',
    payload: { name: projectId, description: 'A test project.' },
  });
  expect(createRes.statusCode).toBe(201);

  const loopRes = await app.inject({
    method: 'POST',
    url: `/api/projects/${projectId}/loops`,
    payload: { title: 'Test idea', ideaMarkdown: 'Do the thing.' },
  });
  expect(loopRes.statusCode).toBe(201);

  const startRes = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/stage/start` });
  expect(startRes.statusCode).toBe(200);

  await waitForStatus(projectId, (s) => s !== 'running');

  const state = await loadState(projectId);
  expect(state?.currentStage).toBe('PLAN_REVIEW');
  expect(state?.currentStatus).toBe('awaiting_review');
  return state!.currentLoopId;
}

describe('Reviewer Q&A during Planning review', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildServer();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  describe('submit_plan structured openQuestions round-trip', () => {
    const PROJECT_ID = 'test-planqa-submit';

    afterAll(async () => {
      await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
    });

    it('writes the structured {question, options} shape into plan.md frontmatter', async () => {
      const loopId = await runPlanningToReview(app, PROJECT_ID, '# Plan\n\nDo the thing.');
      const raw = await fs.readFile(paths.planMdPath(PROJECT_ID, loopId), 'utf8');
      const { data } = readFrontmatterDoc<{ openQuestions: unknown }>(raw);
      expect(data.openQuestions).toEqual(STRUCTURED_OPEN_QUESTIONS);
    });
  });

  describe('applyReview(approved) with questionAnswers', () => {
    const PROJECT_ID = 'test-planqa-approved';

    afterAll(async () => {
      await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
    });

    it('prepends the Reviewer Answers section ahead of the original plan body', async () => {
      const loopId = await runPlanningToReview(app, PROJECT_ID, '# Plan\n\nDo the thing.');
      const before = readFrontmatterDoc(await fs.readFile(paths.planMdPath(PROJECT_ID, loopId), 'utf8'));
      expect(before.content).not.toContain('Reviewer Answers to Open Questions');

      const res = await app.inject({
        method: 'POST',
        url: `/api/projects/${PROJECT_ID}/stage/review`,
        payload: { status: 'approved', questionAnswers: QUESTION_ANSWERS },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().currentStage).toBe('AGENT_DESIGN');

      const after = readFrontmatterDoc(await fs.readFile(paths.planMdPath(PROJECT_ID, loopId), 'utf8'));
      expect(after.content.startsWith('## Reviewer Answers to Open Questions')).toBe(true);
      expect(after.content).toContain('Which database should this use?');
      expect(after.content).toContain('Postgres');
      expect(after.content).toContain('What should the rate limit be?');
      expect(after.content).toContain('100 requests/minute');
      // The original body still follows the prepended section.
      expect(after.content.indexOf('Do the thing.')).toBeGreaterThan(
        after.content.indexOf('Reviewer Answers to Open Questions'),
      );
    });
  });

  describe('applyReview(edited) with questionAnswers', () => {
    const PROJECT_ID = 'test-planqa-edited';

    afterAll(async () => {
      await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
    });

    it('prepends the Reviewer Answers section ahead of the edited body', async () => {
      const loopId = await runPlanningToReview(app, PROJECT_ID, '# Plan\n\nOriginal body.');

      const editedContent = '# Edited Plan\n\nA reviewer-edited body.';
      const res = await app.inject({
        method: 'POST',
        url: `/api/projects/${PROJECT_ID}/stage/review`,
        payload: { status: 'edited', editedContent, questionAnswers: QUESTION_ANSWERS },
      });
      expect(res.statusCode).toBe(200);

      const after = readFrontmatterDoc(await fs.readFile(paths.planMdPath(PROJECT_ID, loopId), 'utf8'));
      expect(after.content.startsWith('## Reviewer Answers to Open Questions')).toBe(true);
      expect(after.content).toContain('A reviewer-edited body.');
      expect(after.content.indexOf('A reviewer-edited body.')).toBeGreaterThan(
        after.content.indexOf('Reviewer Answers to Open Questions'),
      );
      // The pre-edit body must be gone.
      expect(after.content).not.toContain('Original body.');
    });
  });

  describe('applyReview(rejected) with questionAnswers', () => {
    const PROJECT_ID = 'test-planqa-rejected';

    afterAll(async () => {
      await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
    });

    it('folds notes + rendered Q&A into review.json, leaving plan.md untouched', async () => {
      const loopId = await runPlanningToReview(app, PROJECT_ID, '# Plan\n\nDo the thing.');
      const planBefore = await fs.readFile(paths.planMdPath(PROJECT_ID, loopId), 'utf8');

      const humanNotes = 'The approach in section 2 needs rework.';
      const res = await app.inject({
        method: 'POST',
        url: `/api/projects/${PROJECT_ID}/stage/review`,
        payload: { status: 'rejected', notes: humanNotes, questionAnswers: QUESTION_ANSWERS },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().currentStage).toBe('PLANNING');

      const reviewRaw = await fs.readFile(paths.planReviewPath(PROJECT_ID, loopId), 'utf8');
      const decision = JSON.parse(reviewRaw) as ReviewDecision;
      expect(decision.notes).toContain(humanNotes);
      expect(decision.notes).toContain('Reviewer Answers to Open Questions');
      expect(decision.notes).toContain('Which database should this use?');
      expect(decision.notes).toContain('Postgres');
      expect(decision.questionAnswers).toEqual(QUESTION_ANSWERS);

      const planAfter = await fs.readFile(paths.planMdPath(PROJECT_ID, loopId), 'utf8');
      expect(planAfter).toBe(planBefore);
    });
  });

  describe('GET /:id/loops/:loopId/plan normalizes legacy string-array openQuestions', () => {
    const PROJECT_ID = 'test-planqa-legacy';
    const LOOP_ID = 'loop-0001';

    beforeAll(async () => {
      await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
      await fs.mkdir(paths.planDir(PROJECT_ID, LOOP_ID), { recursive: true });
      const legacyDoc = writeFrontmatterDoc(
        {
          loopId: LOOP_ID,
          summary: 'Legacy plan.',
          risks: [],
          openQuestions: ['What should the timeout be?', 'Which auth provider?'],
          submittedAt: new Date().toISOString(),
        },
        '# Legacy Plan\n\nBody text.',
      );
      await fs.writeFile(paths.planMdPath(PROJECT_ID, LOOP_ID), legacyDoc, 'utf8');
    });

    afterAll(async () => {
      await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
    });

    it('normalizes each legacy string entry into {question, options: []}', async () => {
      const res = await app.inject({ method: 'GET', url: `/api/projects/${PROJECT_ID}/loops/${LOOP_ID}/plan` });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.frontmatter.openQuestions).toEqual([
        { question: 'What should the timeout be?', options: [] },
        { question: 'Which auth provider?', options: [] },
      ]);
    });
  });

  describe('POST /:id/stage/review rejects a malformed questionAnswers entry', () => {
    const PROJECT_ID = 'test-planqa-malformed';

    it('400s naming the missing field, before any project/state lookup', async () => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/projects/${PROJECT_ID}/stage/review`,
        payload: {
          status: 'approved',
          // Missing `answer` — malformed.
          questionAnswers: [{ question: 'Which database?' }],
        },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().message).toMatch(/questionAnswers/);
      expect(res.json().message).toMatch(/answer/);
    });
  });
});
