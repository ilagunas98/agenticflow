import fs from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server.js';
import type { QueryFn } from '../src/claude/client.js';
import { ClaudeClient } from '../src/claude/client.js';
import {
  SUBMIT_AGENT_TEAM_MCP_NAME,
  SUBMIT_AGENT_TEAM_TOOL,
  SUBMIT_PLAN_MCP_NAME,
  SUBMIT_PLAN_TOOL,
} from '../src/claude/tools/submissionTools.js';
import { loadState, registerStageHandler } from '../src/orchestrator/orchestrator.js';
import { AgentDesignStageHandler } from '../src/orchestrator/stages/agentDesign.js';
import { PlanningStageHandler } from '../src/orchestrator/stages/planning.js';
import * as paths from '../src/projects/paths.js';
import {
  agentTeamManifestSchema,
  agentTeamSubmissionSchema,
  planSubmissionSchema,
  type ReviewDecision,
} from '../src/projects/schemas.js';
import { readFrontmatterDoc } from '../src/utils/markdown.js';
import { callSdkTool, waitForStatus } from './testHelpers.js';

/**
 * Structured `openQuestions` a fake `submit_agent_team` call submits, and the
 * corresponding reviewer answers a test posts back through `/stage/review`.
 */
const STRUCTURED_OPEN_QUESTIONS = [
  { question: 'Should the reviewer agent get write access?', options: ['Yes', 'No'] },
  { question: 'How many subagents should own test coverage?', options: [] as string[] },
];

const QUESTION_ANSWERS = [
  { question: 'Should the reviewer agent get write access?', answer: 'No' },
  { question: 'How many subagents should own test coverage?', answer: 'One, test-runner.' },
];

const ORIGINAL_ORCHESTRATION_NOTES = 'Delegate review to code-reviewer, tests to test-runner.';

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

/** A minimal fake Planning run — this file cares about Agent Design's Q&A, not Planning's. */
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

/** A fake SDKMessage stream that genuinely invokes submit_agent_team with structured openQuestions. */
function makeFakeAgentDesignQueryFn(): QueryFn {
  return async function* fakeAgentDesign({ options }) {
    const sessionId = 'fake-agent-design';
    yield systemInit(sessionId, options?.cwd ?? '');

    const agents = [
      {
        name: 'code-reviewer',
        description: 'Reviews code changes for correctness and style.',
        systemPrompt: 'You are a meticulous code reviewer.',
        tools: ['Read', 'Grep', 'Glob'],
        rationale: 'Keep quality high without giving it write access.',
      },
      {
        name: 'test-runner',
        description: 'Runs the test suite and reports failures.',
        systemPrompt: 'You run tests and summarize failures.',
        tools: ['Bash', 'Read'],
        rationale: 'Automate verification during implementation.',
      },
    ];
    const submission = agentTeamSubmissionSchema.parse({
      orchestrationNotes: ORIGINAL_ORCHESTRATION_NOTES,
      agents,
      openQuestions: STRUCTURED_OPEN_QUESTIONS,
    });
    await callSdkTool(options!.mcpServers!.submissions as any, SUBMIT_AGENT_TEAM_TOOL, submission);
    yield assistantToolUse(sessionId, SUBMIT_AGENT_TEAM_MCP_NAME, submission);
    yield resultSuccess(sessionId, 0.02);
  };
}

/**
 * Runs Planning (approved, no Q&A) then Agent Design (via the fake client)
 * for a fresh project, landing on AGENT_DESIGN_REVIEW/awaiting_review.
 */
async function runAgentDesignToReview(app: FastifyInstance, projectId: string): Promise<string> {
  await fs.rm(paths.projectDir(projectId), { recursive: true, force: true });

  registerStageHandler('PLANNING', new PlanningStageHandler(new ClaudeClient(makeFakePlanningQueryFn())));
  registerStageHandler('AGENT_DESIGN', new AgentDesignStageHandler(new ClaudeClient(makeFakeAgentDesignQueryFn())));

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

  const afterPlanning = await loadState(projectId);
  expect(afterPlanning?.currentStage).toBe('PLAN_REVIEW');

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

  const state = await loadState(projectId);
  expect(state?.currentStage).toBe('AGENT_DESIGN_REVIEW');
  expect(state?.currentStatus).toBe('awaiting_review');
  return state!.currentLoopId;
}

describe('Reviewer Q&A during Agent Design review', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildServer();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  describe('submit_agent_team structured openQuestions round-trip', () => {
    const PROJECT_ID = 'test-agentdesignqa-submit';

    afterAll(async () => {
      await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
    });

    it('writes the structured {question, options} shape into manifest.json', async () => {
      const loopId = await runAgentDesignToReview(app, PROJECT_ID);
      const manifestRaw = await fs.readFile(paths.agentTeamManifestPath(PROJECT_ID, loopId), 'utf8');
      const manifest = agentTeamManifestSchema.parse(JSON.parse(manifestRaw));
      expect(manifest.openQuestions).toEqual(STRUCTURED_OPEN_QUESTIONS);
    });

    it('returns openQuestions from GET /:id/loops/:loopId/agent-team', async () => {
      const state = await loadState(PROJECT_ID);
      const loopId = state!.currentLoopId;
      const res = await app.inject({
        method: 'GET',
        url: `/api/projects/${PROJECT_ID}/loops/${loopId}/agent-team`,
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().openQuestions).toEqual(STRUCTURED_OPEN_QUESTIONS);
    });
  });

  describe('applyReview(approved) with questionAnswers', () => {
    const PROJECT_ID = 'test-agentdesignqa-approved';

    afterAll(async () => {
      await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
    });

    it('prepends the Reviewer Answers section onto orchestrationNotes, leaving staged .md files and promotion untouched', async () => {
      const loopId = await runAgentDesignToReview(app, PROJECT_ID);

      const beforeManifest = agentTeamManifestSchema.parse(
        JSON.parse(await fs.readFile(paths.agentTeamManifestPath(PROJECT_ID, loopId), 'utf8')),
      );
      expect(beforeManifest.orchestrationNotes).toBe(ORIGINAL_ORCHESTRATION_NOTES);

      const stagedReviewerBefore = await fs.readFile(
        paths.agentTeamMdPath(PROJECT_ID, loopId, 'code-reviewer'),
        'utf8',
      );

      const res = await app.inject({
        method: 'POST',
        url: `/api/projects/${PROJECT_ID}/stage/review`,
        payload: { status: 'approved', questionAnswers: QUESTION_ANSWERS },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().currentStage).toBe('IMPLEMENTATION');

      const afterManifest = agentTeamManifestSchema.parse(
        JSON.parse(await fs.readFile(paths.agentTeamManifestPath(PROJECT_ID, loopId), 'utf8')),
      );
      expect(afterManifest.orchestrationNotes.startsWith('## Reviewer Answers to Open Questions')).toBe(true);
      expect(afterManifest.orchestrationNotes).toContain('Should the reviewer agent get write access?');
      expect(afterManifest.orchestrationNotes).toContain('No');
      expect(afterManifest.orchestrationNotes).toContain('How many subagents should own test coverage?');
      expect(afterManifest.orchestrationNotes).toContain('One, test-runner.');
      // The original notes still follow the prepended section.
      expect(afterManifest.orchestrationNotes.indexOf(ORIGINAL_ORCHESTRATION_NOTES)).toBeGreaterThan(
        afterManifest.orchestrationNotes.indexOf('Reviewer Answers to Open Questions'),
      );

      // Staged .md agent files are untouched by the Q&A merge (it only ever writes manifest.json).
      const stagedReviewerAfter = await fs.readFile(
        paths.agentTeamMdPath(PROJECT_ID, loopId, 'code-reviewer'),
        'utf8',
      );
      expect(stagedReviewerAfter).toBe(stagedReviewerBefore);

      // Promotion behaves exactly as it does without Q&A: both agents land in the live discovery path.
      const liveNames = (await fs.readdir(paths.liveAgentsDir(PROJECT_ID))).sort();
      expect(liveNames).toEqual(['code-reviewer.md', 'test-runner.md']);
      const livePrompt = readFrontmatterDoc<Record<string, unknown>>(
        await fs.readFile(paths.agentTeamMdPath(PROJECT_ID, loopId, 'code-reviewer'), 'utf8'),
      );
      expect(livePrompt.data.description).toContain('Reviews code');
    });
  });

  describe('applyReview(edited) with questionAnswers', () => {
    const PROJECT_ID = 'test-agentdesignqa-edited';

    afterAll(async () => {
      await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
    });

    it('prepends the Reviewer Answers section onto orchestrationNotes on an edited decision too', async () => {
      const loopId = await runAgentDesignToReview(app, PROJECT_ID);

      const res = await app.inject({
        method: 'POST',
        url: `/api/projects/${PROJECT_ID}/stage/review`,
        payload: { status: 'edited', questionAnswers: QUESTION_ANSWERS },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().currentStage).toBe('IMPLEMENTATION');

      const afterManifest = agentTeamManifestSchema.parse(
        JSON.parse(await fs.readFile(paths.agentTeamManifestPath(PROJECT_ID, loopId), 'utf8')),
      );
      expect(afterManifest.orchestrationNotes.startsWith('## Reviewer Answers to Open Questions')).toBe(true);
      expect(afterManifest.orchestrationNotes).toContain('Should the reviewer agent get write access?');

      // Promotion still ran normally.
      const liveNames = (await fs.readdir(paths.liveAgentsDir(PROJECT_ID))).sort();
      expect(liveNames).toEqual(['code-reviewer.md', 'test-runner.md']);
    });
  });

  describe('applyReview(rejected) with questionAnswers', () => {
    const PROJECT_ID = 'test-agentdesignqa-rejected';

    afterAll(async () => {
      await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
    });

    it('folds notes + rendered Q&A into review.json, leaving the manifest untouched', async () => {
      const loopId = await runAgentDesignToReview(app, PROJECT_ID);
      const manifestBefore = await fs.readFile(paths.agentTeamManifestPath(PROJECT_ID, loopId), 'utf8');

      const humanNotes = 'The test-runner agent should also run lint.';
      const res = await app.inject({
        method: 'POST',
        url: `/api/projects/${PROJECT_ID}/stage/review`,
        payload: { status: 'rejected', notes: humanNotes, questionAnswers: QUESTION_ANSWERS },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().currentStage).toBe('AGENT_DESIGN');

      const reviewRaw = await fs.readFile(paths.agentTeamReviewPath(PROJECT_ID, loopId), 'utf8');
      const decision = JSON.parse(reviewRaw) as ReviewDecision;
      expect(decision.notes).toContain(humanNotes);
      expect(decision.notes).toContain('Reviewer Answers to Open Questions');
      expect(decision.notes).toContain('Should the reviewer agent get write access?');
      expect(decision.notes).toContain('No');
      expect(decision.questionAnswers).toEqual(QUESTION_ANSWERS);

      // This is exactly the file a resumed AGENT_DESIGN retry's readRejectionNotes
      // reads back (orchestrator.ts) — same path, same `notes` field asserted above.
      const manifestAfter = await fs.readFile(paths.agentTeamManifestPath(PROJECT_ID, loopId), 'utf8');
      expect(manifestAfter).toBe(manifestBefore);

      // No promotion on a rejection — the live discovery path was never created.
      await expect(fs.access(paths.liveAgentsDir(PROJECT_ID))).rejects.toThrow();
    });
  });

  describe('POST /:id/stage/review rejects a malformed questionAnswers entry', () => {
    const PROJECT_ID = 'test-agentdesignqa-malformed';

    it('400s naming the missing field, before any project/state lookup', async () => {
      const res = await app.inject({
        method: 'POST',
        url: `/api/projects/${PROJECT_ID}/stage/review`,
        payload: {
          status: 'approved',
          // Missing `answer` — malformed.
          questionAnswers: [{ question: 'Should the reviewer agent get write access?' }],
        },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().message).toMatch(/questionAnswers/);
      expect(res.json().message).toMatch(/answer/);
    });
  });
});
