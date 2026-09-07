import fs from 'node:fs/promises';
import path from 'node:path';
import simpleGit from 'simple-git';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ClaudeClient, type QueryFn } from '../src/claude/client.js';
import {
  MARK_IMPLEMENTATION_COMPLETE_MCP_NAME,
  MARK_IMPLEMENTATION_COMPLETE_TOOL,
} from '../src/claude/tools/submissionTools.js';
import { ImplementationStageHandler } from '../src/orchestrator/stages/implementation.js';
import type { StageRunContext } from '../src/orchestrator/orchestrator.js';
import * as paths from '../src/projects/paths.js';
import { createProject } from '../src/projects/projectStore.js';
import { implementationCompletionSchema } from '../src/projects/schemas.js';
import { callSdkTool } from './testHelpers.js';

// Covers the wiring in orchestrator/stages/implementation.ts that writes
// implementation/agent-invocations.json (claude/agentInvocations.ts). Drives
// ImplementationStageHandler directly, mirroring promotionRollback.test.ts's
// direct-call style, rather than the full pipeline/HTTP story in
// fullLoop.integration.test.ts.

const DELEGATING_PROJECT_ID = 'test-agent-invocations-delegating';
const NON_DELEGATING_PROJECT_ID = 'test-agent-invocations-none';
const LOOP_ID = 'loop-0001';

// --- Message-building helpers, mirroring fullLoop.integration.test.ts ---

function systemInit(sessionId: string, cwd: string) {
  return {
    type: 'system',
    subtype: 'init',
    session_id: sessionId,
    cwd,
    tools: [],
    mcp_servers: [],
    model: 'claude-test',
    permissionMode: 'bypassPermissions',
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
    uuid: `msg-${toolName}-${Math.random()}`,
    message: {
      id: `msg-${toolName}`,
      role: 'assistant',
      model: 'claude-test',
      content: [
        { type: 'text', text: `Calling ${toolName}.` },
        { type: 'tool_use', id: `tool-${toolName}-${Math.random()}`, name: toolName, input },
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
    result: 'Implementation complete.',
    stop_reason: 'tool_use',
    total_cost_usd: costUsd,
    usage: {},
    modelUsage: {},
    permission_denials: [],
  } as any;
}

async function setUpProject(projectId: string): Promise<void> {
  await fs.rm(paths.projectDir(projectId), { recursive: true, force: true });
  await createProject({ name: projectId, description: 'Agent invocations fixture.' });

  // A committed file so the repo has a HEAD — currentSha(cwd) throws on an
  // empty repo, and the handler captures the pre-stage sha before the model
  // turn runs.
  const codeDir = paths.codeDir(projectId);
  await fs.writeFile(path.join(codeDir, 'README.md'), '# fixture\n', 'utf8');
  const git = simpleGit(codeDir);
  await git.add('README.md');
  await git.commit('chore: init');
}

const completion = implementationCompletionSchema.parse({
  summary: 'Implemented the fixture.',
  knownIssues: [],
  filesTouched: [],
});

/** Delegates to two subagents before completing. */
const makeDelegatingQueryFn = (): QueryFn =>
  async function* fakeDelegating({ options }) {
    const sessionId = 'fake-delegating';
    yield systemInit(sessionId, options?.cwd ?? '');
    yield assistantToolUse(sessionId, 'Agent', {
      subagent_type: 'test-writer',
      description: 'Write tests for the fixture.',
    });
    yield assistantToolUse(sessionId, 'Agent', {
      subagent_type: 'code-reviewer',
      description: 'Review the fixture change.',
    });
    await callSdkTool(options!.mcpServers!.submissions as any, MARK_IMPLEMENTATION_COMPLETE_TOOL, completion);
    yield assistantToolUse(sessionId, MARK_IMPLEMENTATION_COMPLETE_MCP_NAME, completion);
    yield resultSuccess(sessionId, 0.02);
  };

/** Completes without ever calling the Agent tool. */
const makeNonDelegatingQueryFn = (): QueryFn =>
  async function* fakeNonDelegating({ options }) {
    const sessionId = 'fake-non-delegating';
    yield systemInit(sessionId, options?.cwd ?? '');
    await callSdkTool(options!.mcpServers!.submissions as any, MARK_IMPLEMENTATION_COMPLETE_TOOL, completion);
    yield assistantToolUse(sessionId, MARK_IMPLEMENTATION_COMPLETE_MCP_NAME, completion);
    yield resultSuccess(sessionId, 0.01);
  };

describe('Implementation stage writes implementation/agent-invocations.json', () => {
  afterAll(async () => {
    await fs.rm(paths.projectDir(DELEGATING_PROJECT_ID), { recursive: true, force: true });
    await fs.rm(paths.projectDir(NON_DELEGATING_PROJECT_ID), { recursive: true, force: true });
  });

  it('captures every Agent delegation, in call order, when the run delegates', async () => {
    await setUpProject(DELEGATING_PROJECT_ID);
    const handler = new ImplementationStageHandler(new ClaudeClient(makeDelegatingQueryFn()));

    const ctx: StageRunContext = { projectId: DELEGATING_PROJECT_ID, loopId: LOOP_ID, stage: 'IMPLEMENTATION' };
    await handler.run(ctx);

    const raw = await fs.readFile(
      paths.implementationAgentInvocationsPath(DELEGATING_PROJECT_ID, LOOP_ID),
      'utf8',
    );
    expect(JSON.parse(raw)).toEqual([
      { subagentType: 'test-writer', description: 'Write tests for the fixture.' },
      { subagentType: 'code-reviewer', description: 'Review the fixture change.' },
    ]);

    // completion.json is written by the model's own tool call and then
    // enriched in-place with the computed summary — read it back and parse
    // it with the real schema, the same way Bug Fix's context assembly does.
    const completionRaw = await fs.readFile(
      paths.implementationCompletionPath(DELEGATING_PROJECT_ID, LOOP_ID),
      'utf8',
    );
    const parsedCompletion = implementationCompletionSchema.parse(JSON.parse(completionRaw));
    expect(parsedCompletion.agentInvocationsSummary).toEqual({
      count: 2,
      subagents: ['test-writer', 'code-reviewer'],
    });
  });

  it('writes an empty array (not a missing file) when the run never delegates', async () => {
    await setUpProject(NON_DELEGATING_PROJECT_ID);
    const handler = new ImplementationStageHandler(new ClaudeClient(makeNonDelegatingQueryFn()));

    const ctx: StageRunContext = {
      projectId: NON_DELEGATING_PROJECT_ID,
      loopId: LOOP_ID,
      stage: 'IMPLEMENTATION',
    };
    await handler.run(ctx);

    const raw = await fs.readFile(
      paths.implementationAgentInvocationsPath(NON_DELEGATING_PROJECT_ID, LOOP_ID),
      'utf8',
    );
    expect(JSON.parse(raw)).toEqual([]);

    const completionRaw = await fs.readFile(
      paths.implementationCompletionPath(NON_DELEGATING_PROJECT_ID, LOOP_ID),
      'utf8',
    );
    const parsedCompletion = implementationCompletionSchema.parse(JSON.parse(completionRaw));
    expect(parsedCompletion.agentInvocationsSummary).toEqual({ count: 0, subagents: [] });
  });
});
