import fs from 'node:fs/promises';
import simpleGit from 'simple-git';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server.js';
import { assembleBugfixContext } from '../src/claude/contextAssembly.js';
import type { QueryFn } from '../src/claude/client.js';
import { ClaudeClient } from '../src/claude/client.js';
import {
  MARK_IMPLEMENTATION_COMPLETE_MCP_NAME,
  MARK_IMPLEMENTATION_COMPLETE_TOOL,
  SUBMIT_AGENT_TEAM_MCP_NAME,
  SUBMIT_AGENT_TEAM_TOOL,
  SUBMIT_PLAN_MCP_NAME,
  SUBMIT_PLAN_TOOL,
} from '../src/claude/tools/submissionTools.js';
import { loadState, registerStageHandler } from '../src/orchestrator/orchestrator.js';
import { AgentDesignStageHandler } from '../src/orchestrator/stages/agentDesign.js';
import { ImplementationStageHandler } from '../src/orchestrator/stages/implementation.js';
import { PlanningStageHandler } from '../src/orchestrator/stages/planning.js';
import * as paths from '../src/projects/paths.js';
import { getProject } from '../src/projects/projectStore.js';
import {
  agentTeamSubmissionSchema,
  implementationCompletionSchema,
  planSubmissionSchema,
  type ReviewDecision,
} from '../src/projects/schemas.js';
import { callSdkTool, waitForStatus } from './testHelpers.js';

/**
 * Structured `openQuestions` a fake `mark_implementation_complete` call
 * submits, and the corresponding reviewer answers a test posts back through
 * `/stage/review`.
 */
const STRUCTURED_OPEN_QUESTIONS = [
  { question: 'Should hello.txt be localized?', options: ['Yes', 'No'] },
  { question: 'What edge cases are still untested?', options: [] as string[] },
];

const QUESTION_ANSWERS = [
  { question: 'Should hello.txt be localized?', answer: 'No, English only for now.' },
  { question: 'What edge cases are still untested?', answer: 'Empty input and very long strings.' },
];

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

function assistantToolUse(sessionId: string, toolName: string, input: unknown) {
  return {
    type: 'assistant',
    session_id: sessionId,
    parent_tool_use_id: null,
    uuid: `msg-${toolName}`,
    message: {
      id: `msg-${toolName}`,
      role: 'assistant',
      model: 'claude-test',
      content: [{ type: 'tool_use', id: `tool-${toolName}`, name: toolName, input }],
      stop_reason: 'tool_use',
      usage: {},
    },
  } as any;
}

function resultSuccess(sessionId: string, costUsd: number) {
  return {
    type: 'result',
    subtype: 'success',
    session_id: sessionId,
    uuid: `res-${sessionId}`,
    duration_ms: 10,
    duration_api_ms: 5,
    is_error: false,
    num_turns: 1,
    result: 'done',
    stop_reason: 'tool_use',
    total_cost_usd: costUsd,
    usage: {},
    modelUsage: {},
    permission_denials: [],
  } as any;
}

/** A minimal fake Planning run — this file cares about Implementation's Q&A, not Planning's. */
function makeFakePlanningQueryFn(): QueryFn {
  return async function* fakePlanning({ options }) {
    const sessionId = 'fake-planning';
    yield systemInit(sessionId, options?.cwd ?? '');
    const submission = planSubmissionSchema.parse({
      markdown: '# Plan\n\nDo the thing.',
      summary: 'A minimal plan.',
      risks: [],
      openQuestions: [],
    });
    await callSdkTool(options!.mcpServers!.submissions as any, SUBMIT_PLAN_TOOL, submission);
    yield assistantToolUse(sessionId, SUBMIT_PLAN_MCP_NAME, submission);
    yield resultSuccess(sessionId, 0.01);
  };
}

/** A minimal fake Agent Design run — no openQuestions of its own, just enough for promotion to run. */
function makeFakeAgentDesignQueryFn(): QueryFn {
  return async function* fakeAgentDesign({ options }) {
    const sessionId = 'fake-agent-design';
    yield systemInit(sessionId, options?.cwd ?? '');
    const submission = agentTeamSubmissionSchema.parse({
      orchestrationNotes: 'Delegate review to code-reviewer.',
      agents: [
        {
          name: 'code-reviewer',
          description: 'Reviews code changes for correctness and style.',
          systemPrompt: 'You are a meticulous code reviewer.',
          tools: ['Read', 'Grep', 'Glob'],
          rationale: 'Keep quality high without giving it write access.',
        },
      ],
      openQuestions: [],
    });
    await callSdkTool(options!.mcpServers!.submissions as any, SUBMIT_AGENT_TEAM_TOOL, submission);
    yield assistantToolUse(sessionId, SUBMIT_AGENT_TEAM_MCP_NAME, submission);
    yield resultSuccess(sessionId, 0.02);
  };
}

/**
 * Simulates real coding work: writes + commits a file in cwd (so diffSince()
 * has something to capture), then genuinely invokes
 * mark_implementation_complete with structured openQuestions.
 */
function makeFakeImplementationQueryFn(fileContent: string): QueryFn {
  return async function* fakeImplementation({ options }) {
    const sessionId = 'fake-implementation';
    const cwd = options?.cwd ?? '';
    yield systemInit(sessionId, cwd);

    await fs.writeFile(`${cwd}/hello.txt`, fileContent, 'utf8');
    const git = simpleGit(cwd);
    await git.add('hello.txt');
    await git.commit('feat: implement hello');

    const completion = implementationCompletionSchema.parse({
      summary: 'Implemented hello.txt.',
      knownIssues: [],
      filesTouched: ['hello.txt'],
      openQuestions: STRUCTURED_OPEN_QUESTIONS,
    });
    await callSdkTool(options!.mcpServers!.submissions as any, MARK_IMPLEMENTATION_COMPLETE_TOOL, completion);
    yield assistantToolUse(sessionId, MARK_IMPLEMENTATION_COMPLETE_MCP_NAME, completion);
    yield resultSuccess(sessionId, 0.05);
  };
}

/**
 * Runs Planning (approved) -> Agent Design (approved, promoted) ->
 * Implementation (via the fake client, with structured openQuestions) for a
 * fresh project, landing on IMPLEMENTATION_REVIEW/awaiting_review.
 */
async function runImplementationToReview(app: FastifyInstance, projectId: string): Promise<string> {
  await fs.rm(paths.projectDir(projectId), { recursive: true, force: true });

  registerStageHandler('PLANNING', new PlanningStageHandler(new ClaudeClient(makeFakePlanningQueryFn())));
  registerStageHandler('AGENT_DESIGN', new AgentDesignStageHandler(new ClaudeClient(makeFakeAgentDesignQueryFn())));
  registerStageHandler(
    'IMPLEMENTATION',
    new ImplementationStageHandler(new ClaudeClient(makeFakeImplementationQueryFn('hello v1\n'))),
  );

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

  const startPlanningRes = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/stage/start` });
  expect(startPlanningRes.statusCode).toBe(200);
  await waitForStatus(projectId, (s) => s !== 'running');
  expect((await loadState(projectId))?.currentStage).toBe('PLAN_REVIEW');

  const approvePlanRes = await app.inject({
    method: 'POST',
    url: `/api/projects/${projectId}/stage/review`,
    payload: { status: 'approved' },
  });
  expect(approvePlanRes.statusCode).toBe(200);
  expect(approvePlanRes.json().currentStage).toBe('AGENT_DESIGN');

  const startAgentDesignRes = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/stage/start` });
  expect(startAgentDesignRes.statusCode).toBe(200);
  await waitForStatus(projectId, (s) => s !== 'running');
  expect((await loadState(projectId))?.currentStage).toBe('AGENT_DESIGN_REVIEW');

  const approveTeamRes = await app.inject({
    method: 'POST',
    url: `/api/projects/${projectId}/stage/review`,
    payload: { status: 'approved' },
  });
  expect(approveTeamRes.statusCode).toBe(200);
  expect(approveTeamRes.json().currentStage).toBe('IMPLEMENTATION');

  const startImplementationRes = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/stage/start` });
  expect(startImplementationRes.statusCode).toBe(200);
  await waitForStatus(projectId, (s) => s !== 'running');

  const state = await loadState(projectId);
  expect(state?.currentStage).toBe('IMPLEMENTATION_REVIEW');
  expect(state?.currentStatus).toBe('awaiting_review');
  return state!.currentLoopId;
}

describe('Reviewer Q&A during Implementation review', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildServer();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  describe('mark_implementation_complete structured openQuestions round-trip', () => {
    const PROJECT_ID = 'test-implqa-submit';

    afterAll(async () => {
      await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
    });

    it('writes the structured {question, options} shape into completion.json', async () => {
      const loopId = await runImplementationToReview(app, PROJECT_ID);
      const raw = await fs.readFile(paths.implementationCompletionPath(PROJECT_ID, loopId), 'utf8');
      const completion = implementationCompletionSchema.parse(JSON.parse(raw));
      expect(completion.openQuestions).toEqual(STRUCTURED_OPEN_QUESTIONS);
    });

    it('returns openQuestions from GET /:id/loops/:loopId/implementation/completion', async () => {
      const state = await loadState(PROJECT_ID);
      const loopId = state!.currentLoopId;
      const res = await app.inject({
        method: 'GET',
        url: `/api/projects/${PROJECT_ID}/loops/${loopId}/implementation/completion`,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().openQuestions).toEqual(STRUCTURED_OPEN_QUESTIONS);
    });
  });

  describe('applyReview(approved) with questionAnswers', () => {
    const PROJECT_ID = 'test-implqa-approved';

    afterAll(async () => {
      await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
    });

    it('folds the rendered Q&A section into implementation/review.json notes', async () => {
      const loopId = await runImplementationToReview(app, PROJECT_ID);

      const res = await app.inject({
        method: 'POST',
        url: `/api/projects/${PROJECT_ID}/stage/review`,
        payload: { status: 'approved', questionAnswers: QUESTION_ANSWERS },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().currentStage).toBe('BUGFIX');

      const reviewRaw = await fs.readFile(paths.implementationReviewPath(PROJECT_ID, loopId), 'utf8');
      const decision = JSON.parse(reviewRaw) as ReviewDecision;
      expect(decision.status).toBe('approved');
      expect(decision.notes).toContain('Reviewer Answers to Open Questions');
      expect(decision.notes).toContain('Should hello.txt be localized?');
      expect(decision.notes).toContain('No, English only for now.');
      expect(decision.notes).toContain('What edge cases are still untested?');
      expect(decision.questionAnswers).toEqual(QUESTION_ANSWERS);
    });

    it('delivers the rendered Q&A section into Bug Fix\'s assembled user prompt via assembleBugfixContext', async () => {
      // Reuses the state left by the previous test in this describe block —
      // BUGFIX/pending, with implementation/review.json's notes already folded.
      const project = await getProject(PROJECT_ID);
      const state = await loadState(PROJECT_ID);
      expect(state?.currentStage).toBe('BUGFIX');
      const loopId = state!.currentLoopId;

      const { userPrompt } = await assembleBugfixContext(project, loopId);
      expect(userPrompt).toContain('## Human reviewer feedback on the implementation');
      expect(userPrompt).toContain('Reviewer Answers to Open Questions');
      expect(userPrompt).toContain('Should hello.txt be localized?');
      expect(userPrompt).toContain('No, English only for now.');
      expect(userPrompt).toContain('What edge cases are still untested?');
      expect(userPrompt).toContain('Empty input and very long strings.');
    });
  });

  describe('applyReview(edited) with questionAnswers', () => {
    const PROJECT_ID = 'test-implqa-edited';

    afterAll(async () => {
      await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
    });

    it('folds the rendered Q&A section into notes on an edited decision too', async () => {
      const loopId = await runImplementationToReview(app, PROJECT_ID);

      const res = await app.inject({
        method: 'POST',
        url: `/api/projects/${PROJECT_ID}/stage/review`,
        payload: { status: 'edited', questionAnswers: QUESTION_ANSWERS },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().currentStage).toBe('BUGFIX');

      const reviewRaw = await fs.readFile(paths.implementationReviewPath(PROJECT_ID, loopId), 'utf8');
      const decision = JSON.parse(reviewRaw) as ReviewDecision;
      expect(decision.notes).toContain('Reviewer Answers to Open Questions');
      expect(decision.notes).toContain('Should hello.txt be localized?');
    });
  });

  describe('applyReview(rejected) with questionAnswers', () => {
    const PROJECT_ID = 'test-implqa-rejected';

    afterAll(async () => {
      await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
    });

    it('folds notes + rendered Q&A into review.json, and the existing code/ revert is unaffected', async () => {
      const loopId = await runImplementationToReview(app, PROJECT_ID);
      const codeDir = paths.codeDir(PROJECT_ID);
      await expect(fs.access(`${codeDir}/hello.txt`)).resolves.toBeUndefined();

      const humanNotes = 'hello.txt should print a friendlier message.';
      const res = await app.inject({
        method: 'POST',
        url: `/api/projects/${PROJECT_ID}/stage/review`,
        payload: { status: 'rejected', notes: humanNotes, questionAnswers: QUESTION_ANSWERS },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().currentStage).toBe('IMPLEMENTATION');

      const reviewRaw = await fs.readFile(paths.implementationReviewPath(PROJECT_ID, loopId), 'utf8');
      const decision = JSON.parse(reviewRaw) as ReviewDecision;
      expect(decision.notes).toContain(humanNotes);
      expect(decision.notes).toContain('Reviewer Answers to Open Questions');
      expect(decision.notes).toContain('Should hello.txt be localized?');
      expect(decision.questionAnswers).toEqual(QUESTION_ANSWERS);

      // The existing IMPLEMENTATION_REVIEW-rejection hard-reset still ran exactly
      // once, unaffected by (and not duplicated by) the new Q&A-folding path.
      await expect(fs.access(`${codeDir}/hello.txt`)).rejects.toThrow();
      // The promoted agent team (committed before Implementation ran) survives the revert.
      await expect(fs.access(`${paths.liveAgentsDir(PROJECT_ID)}/code-reviewer.md`)).resolves.toBeUndefined();
    });
  });

  describe('POST /:id/stage/review rejects a malformed questionAnswers entry', () => {
    const PROJECT_ID = 'test-implqa-malformed';

    it('400s naming the missing field, before any project/state lookup', async () => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/projects/${PROJECT_ID}/stage/review`,
        payload: {
          status: 'approved',
          // Missing `answer` — malformed.
          questionAnswers: [{ question: 'Should hello.txt be localized?' }],
        },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().message).toMatch(/questionAnswers/);
      expect(res.json().message).toMatch(/answer/);
    });
  });
});
