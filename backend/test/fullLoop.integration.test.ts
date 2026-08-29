import fs from 'node:fs/promises';
import simpleGit from 'simple-git';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server.js';
import type { QueryFn } from '../src/claude/client.js';
import { ClaudeClient } from '../src/claude/client.js';
import { renderSubagentFile } from '../src/claude/subagentFiles.js';
import {
  MARK_IMPLEMENTATION_COMPLETE_MCP_NAME,
  SUBMIT_AGENT_TEAM_MCP_NAME,
  SUBMIT_LEARNINGS_MCP_NAME,
  SUBMIT_PLAN_MCP_NAME,
} from '../src/claude/tools/submissionTools.js';
import { config } from '../src/config.js';
import { loadState, registerStageHandler } from '../src/orchestrator/orchestrator.js';
import { AgentDesignStageHandler } from '../src/orchestrator/stages/agentDesign.js';
import { BugfixStageHandler } from '../src/orchestrator/stages/bugfix.js';
import { ImplementationStageHandler } from '../src/orchestrator/stages/implementation.js';
import { PlanningStageHandler } from '../src/orchestrator/stages/planning.js';
import { appendKnowledgeEntries } from '../src/knowledge/knowledgeStore.js';
import * as paths from '../src/projects/paths.js';
import {
  agentTeamManifestSchema,
  implementationCompletionSchema,
  planSubmissionSchema,
} from '../src/projects/schemas.js';
import { readFrontmatterDoc, writeFrontmatterDoc } from '../src/utils/markdown.js';
import { waitForStatus } from './testHelpers.js';

const PROJECT_ID = 'test-full-loop-app';

async function currentLoopId(): Promise<string> {
  const loopId = (await loadState(PROJECT_ID))?.currentLoopId;
  if (!loopId) throw new Error('test setup error: no active loop');
  return loopId;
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
      content: [
        { type: 'text', text: `Calling ${toolName}.` },
        { type: 'tool_use', id: `tool-${toolName}`, name: toolName, input },
      ],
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

const makePlanningQueryFn = (): QueryFn =>
  async function* fakePlanning({ options }) {
    const sessionId = 'fake-planning';
    yield systemInit(sessionId, options?.cwd ?? '');
    const submission = planSubmissionSchema.parse({
      markdown: '# Plan\n\nBuild the CLI in two steps.',
      summary: 'Two-step CLI plan.',
      risks: [],
      openQuestions: [],
    });
    yield assistantToolUse(sessionId, SUBMIT_PLAN_MCP_NAME, submission);

    const loopId = await currentLoopId();
    await fs.mkdir(paths.planDir(PROJECT_ID, loopId), { recursive: true });
    await fs.writeFile(
      paths.planMdPath(PROJECT_ID, loopId),
      writeFrontmatterDoc({ loopId, summary: submission.summary }, submission.markdown),
      'utf8',
    );
    yield resultSuccess(sessionId, 0.01);
  };

const makeAgentDesignQueryFn = (): QueryFn =>
  async function* fakeAgentDesign({ options }) {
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
    const submission = { orchestrationNotes: 'Delegate review to code-reviewer, tests to test-runner.', agents };
    yield assistantToolUse(sessionId, SUBMIT_AGENT_TEAM_MCP_NAME, submission);

    const loopId = await currentLoopId();
    const dir = paths.agentTeamDir(PROJECT_ID, loopId);
    await fs.mkdir(dir, { recursive: true });
    for (const agent of agents) {
      await fs.writeFile(paths.agentTeamMdPath(PROJECT_ID, loopId, agent.name), renderSubagentFile(agent), 'utf8');
    }
    const manifest = agentTeamManifestSchema.parse({
      orchestrationNotes: submission.orchestrationNotes,
      agents: agents.map(({ systemPrompt: _sp, ...rest }) => rest),
    });
    await fs.writeFile(paths.agentTeamManifestPath(PROJECT_ID, loopId), JSON.stringify(manifest, null, 2), 'utf8');

    yield resultSuccess(sessionId, 0.02);
  };

/** Simulates real coding work: writes + commits a file in cwd, so diffSince() has something to capture. */
const makeImplementationQueryFn = (fileContent: string): QueryFn =>
  async function* fakeImplementation({ options }) {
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
    });
    yield assistantToolUse(sessionId, MARK_IMPLEMENTATION_COMPLETE_MCP_NAME, completion);

    const loopId = await currentLoopId();
    await fs.mkdir(paths.implementationDir(PROJECT_ID, loopId), { recursive: true });
    await fs.writeFile(
      paths.implementationCompletionPath(PROJECT_ID, loopId),
      JSON.stringify({ ...completion, submittedAt: new Date().toISOString() }, null, 2),
      'utf8',
    );

    yield resultSuccess(sessionId, 0.05);
  };

const makeBugfixQueryFn = (): QueryFn =>
  async function* fakeBugfix({ options }) {
    const sessionId = 'fake-bugfix';
    yield systemInit(sessionId, options?.cwd ?? '');

    const submission = {
      fixesSummary: 'No bugs found; hello.txt works as expected.',
      learnings: [
        { category: 'testing', title: 'Keep fixtures tiny', body: 'A one-file toy fixture is enough to exercise the pipeline.', tags: ['process'] },
      ],
    };
    yield assistantToolUse(sessionId, SUBMIT_LEARNINGS_MCP_NAME, submission);

    const loopId = await currentLoopId();
    await fs.mkdir(paths.bugfixDir(PROJECT_ID, loopId), { recursive: true });
    await fs.writeFile(
      paths.bugfixReportPath(PROJECT_ID, loopId),
      writeFrontmatterDoc({ loopId, learningsCount: submission.learnings.length }, submission.fixesSummary),
      'utf8',
    );
    await appendKnowledgeEntries(PROJECT_ID, loopId, submission.learnings);

    yield resultSuccess(sessionId, 0.03);
  };

describe('Full loop: Planning -> Agent Design -> promotion -> Implementation -> Bug Fix (mocked Claude client)', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });

    registerStageHandler('PLANNING', new PlanningStageHandler(new ClaudeClient(makePlanningQueryFn())));
    registerStageHandler('AGENT_DESIGN', new AgentDesignStageHandler(new ClaudeClient(makeAgentDesignQueryFn())));
    registerStageHandler(
      'IMPLEMENTATION',
      new ImplementationStageHandler(new ClaudeClient(makeImplementationQueryFn('hello v1\n'))),
    );
    registerStageHandler('BUGFIX', new BugfixStageHandler(new ClaudeClient(makeBugfixQueryFn())));

    app = await buildServer();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
  });

  it('creates the project and starts a loop', async () => {
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/projects',
      payload: { name: 'Test Full Loop App', description: 'A test project.', techStack: 'Node.js' },
    });
    expect(createRes.statusCode).toBe(201);

    const loopRes = await app.inject({
      method: 'POST',
      url: `/api/projects/${PROJECT_ID}/loops`,
      payload: { title: 'Say hello', ideaMarkdown: 'A CLI that prints hello.' },
    });
    expect(loopRes.statusCode).toBe(201);
    expect(loopRes.json().currentStage).toBe('PLANNING');
  });

  it('runs Planning and reaches PLAN_REVIEW', async () => {
    const res = await app.inject({ method: 'POST', url: `/api/projects/${PROJECT_ID}/stage/start` });
    expect(res.statusCode).toBe(200);
    await waitForStatus(PROJECT_ID, (s) => s !== 'running');
    const state = await loadState(PROJECT_ID);
    expect(state?.currentStage).toBe('PLAN_REVIEW');
    expect(state?.currentStatus).toBe('awaiting_review');
  });

  it('approves the plan, landing on AGENT_DESIGN/pending', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/projects/${PROJECT_ID}/stage/review`,
      payload: { status: 'approved' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().currentStage).toBe('AGENT_DESIGN');
    expect(res.json().currentStatus).toBe('pending');
  });

  it('runs Agent Design and reaches AGENT_DESIGN_REVIEW with two staged subagent files', async () => {
    const res = await app.inject({ method: 'POST', url: `/api/projects/${PROJECT_ID}/stage/start` });
    expect(res.statusCode).toBe(200);
    await waitForStatus(PROJECT_ID, (s) => s !== 'running');
    const state = await loadState(PROJECT_ID);
    expect(state?.currentStage).toBe('AGENT_DESIGN_REVIEW');
    expect(state?.currentStatus).toBe('awaiting_review');

    const loopId = state!.currentLoopId;
    const manifestRaw = await fs.readFile(paths.agentTeamManifestPath(PROJECT_ID, loopId), 'utf8');
    const manifest = agentTeamManifestSchema.parse(JSON.parse(manifestRaw));
    expect(manifest.agents.map((a) => a.name).sort()).toEqual(['code-reviewer', 'test-runner']);

    const reviewerRaw = await fs.readFile(paths.agentTeamMdPath(PROJECT_ID, loopId, 'code-reviewer'), 'utf8');
    const { data } = readFrontmatterDoc<Record<string, unknown>>(reviewerRaw);
    expect(data.name).toBe('code-reviewer');
    expect(data.description).toContain('Reviews code');
    expect(data.tools).toEqual(['Read', 'Grep', 'Glob']);

    // Not promoted yet — the live discovery path shouldn't exist until human approval.
    await expect(fs.access(paths.liveAgentsDir(PROJECT_ID))).rejects.toThrow();
  });

  it('rejects the agent team, redoing AGENT_DESIGN with the reviewer notes available to the next run', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/projects/${PROJECT_ID}/stage/review`,
      payload: { status: 'rejected', notes: 'Please also add a docs-writer agent.' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().currentStage).toBe('AGENT_DESIGN');
    expect(res.json().currentStatus).toBe('pending');

    const loopId = (await loadState(PROJECT_ID))!.currentLoopId;
    const reviewRaw = await fs.readFile(paths.agentTeamReviewPath(PROJECT_ID, loopId), 'utf8');
    expect(JSON.parse(reviewRaw).notes).toContain('docs-writer');
  });

  it('reruns Agent Design (picking up the rejection notes via real contextAssembly) and reaches AGENT_DESIGN_REVIEW again', async () => {
    const res = await app.inject({ method: 'POST', url: `/api/projects/${PROJECT_ID}/stage/start` });
    expect(res.statusCode).toBe(200);
    await waitForStatus(PROJECT_ID, (s) => s !== 'running');
    const state = await loadState(PROJECT_ID);
    expect(state?.currentStage).toBe('AGENT_DESIGN_REVIEW');
  });

  it('approves the agent team, which promotes it into code/.claude/agents/ and advances to IMPLEMENTATION', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/projects/${PROJECT_ID}/stage/review`,
      payload: { status: 'approved' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().currentStage).toBe('IMPLEMENTATION');
    expect(res.json().currentStatus).toBe('pending');

    const liveDir = paths.liveAgentsDir(PROJECT_ID);
    const names = (await fs.readdir(liveDir)).sort();
    expect(names).toEqual(['code-reviewer.md', 'test-runner.md']);

    const git = simpleGit(paths.codeDir(PROJECT_ID));
    const log = await git.log({ maxCount: 1 });
    expect(log.latest?.message).toBe('chore: update agent team for loop 1');
  });

  it('runs Implementation and reaches IMPLEMENTATION_REVIEW with a captured diff', async () => {
    const res = await app.inject({ method: 'POST', url: `/api/projects/${PROJECT_ID}/stage/start` });
    expect(res.statusCode).toBe(200);
    await waitForStatus(PROJECT_ID, (s) => s !== 'running');
    const state = await loadState(PROJECT_ID);
    expect(state?.currentStage).toBe('IMPLEMENTATION_REVIEW');
    expect(state?.currentStatus).toBe('awaiting_review');

    const loopId = state!.currentLoopId;
    const diff = await fs.readFile(paths.implementationChangesDiffPath(PROJECT_ID, loopId), 'utf8');
    expect(diff).toContain('hello.txt');
    expect(diff).not.toContain('.claude/agents'); // excluded from the implementation diff

    // The diffstat written beside it: Bug Fix always sees the whole change's
    // shape from this, even when the diff body above is truncated for its prompt.
    const stat = await fs.readFile(paths.implementationChangesStatPath(PROJECT_ID, loopId), 'utf8');
    expect(stat).toContain('hello.txt');
    expect(stat).not.toContain('.claude/agents');

    const completionRaw = await fs.readFile(paths.implementationCompletionPath(PROJECT_ID, loopId), 'utf8');
    expect(implementationCompletionSchema.parse(JSON.parse(completionRaw)).summary).toContain('hello.txt');

    const preStageSha = await fs.readFile(paths.implementationPreStageShaPath(PROJECT_ID, loopId), 'utf8');
    expect(preStageSha.trim()).toHaveLength(40);
  });

  it('rejects the implementation, which hard-resets code/ back to the pre-implementation commit', async () => {
    const codeDir = paths.codeDir(PROJECT_ID);
    await expect(fs.access(`${codeDir}/hello.txt`)).resolves.toBeUndefined();

    const res = await app.inject({
      method: 'POST',
      url: `/api/projects/${PROJECT_ID}/stage/review`,
      payload: { status: 'rejected', notes: 'hello.txt should print a friendlier message.' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().currentStage).toBe('IMPLEMENTATION');
    expect(res.json().currentStatus).toBe('pending');

    // hello.txt was only committed during the (now-reverted) Implementation run.
    await expect(fs.access(`${codeDir}/hello.txt`)).rejects.toThrow();
    // The promoted agent team survives the revert (it was committed before Implementation ran).
    await expect(fs.access(`${paths.liveAgentsDir(PROJECT_ID)}/code-reviewer.md`)).resolves.toBeUndefined();
  });

  it('reruns Implementation and reaches IMPLEMENTATION_REVIEW again', async () => {
    const res = await app.inject({ method: 'POST', url: `/api/projects/${PROJECT_ID}/stage/start` });
    expect(res.statusCode).toBe(200);
    await waitForStatus(PROJECT_ID, (s) => s !== 'running');
    const state = await loadState(PROJECT_ID);
    expect(state?.currentStage).toBe('IMPLEMENTATION_REVIEW');
  });

  it('approves the implementation, landing on BUGFIX/pending', async () => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/projects/${PROJECT_ID}/stage/review`,
      payload: { status: 'approved' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().currentStage).toBe('BUGFIX');
    expect(res.json().currentStatus).toBe('pending');
  });

  it('runs Bug Fix, records a knowledge entry, and completes the loop back to IDEATION', async () => {
    const res = await app.inject({ method: 'POST', url: `/api/projects/${PROJECT_ID}/stage/start` });
    expect(res.statusCode).toBe(200);
    await waitForStatus(PROJECT_ID, (s) => s !== 'running');
    const state = await loadState(PROJECT_ID);
    expect(state?.currentStage).toBe('IDEATION');
    expect(state?.currentStatus).toBe('pending');

    const knowledgeRaw = await fs.readFile(paths.knowledgeJsonlPath(PROJECT_ID), 'utf8');
    const entries = knowledgeRaw.split('\n').filter((l) => l.trim());
    expect(entries.length).toBeGreaterThanOrEqual(1);

    const index = await fs.readFile(paths.knowledgeIndexPath(PROJECT_ID), 'utf8');
    expect(index).toContain('testing');
  });

  it('exposes the same artifacts via the loops/knowledge REST routes', async () => {
    const loopId = 'loop-0001';
    const planRes = await app.inject({ method: 'GET', url: `/api/projects/${PROJECT_ID}/loops/${loopId}/plan` });
    expect(planRes.statusCode).toBe(200);
    expect(planRes.json().markdown).toContain('CLI');

    const teamRes = await app.inject({ method: 'GET', url: `/api/projects/${PROJECT_ID}/loops/${loopId}/agent-team` });
    expect(teamRes.statusCode).toBe(200);
    expect(teamRes.json().agents).toHaveLength(2);

    const diffRes = await app.inject({
      method: 'GET',
      url: `/api/projects/${PROJECT_ID}/loops/${loopId}/implementation/diff`,
    });
    expect(diffRes.statusCode).toBe(200);
    expect(diffRes.body).toContain('hello.txt');

    const knowledgeRes = await app.inject({ method: 'GET', url: `/api/projects/${PROJECT_ID}/knowledge` });
    expect(knowledgeRes.statusCode).toBe(200);
    expect(knowledgeRes.json().length).toBeGreaterThanOrEqual(1);
  });
});
