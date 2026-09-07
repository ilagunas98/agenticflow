import fs from 'node:fs/promises';
import path from 'node:path';
import simpleGit from 'simple-git';
import { afterAll, describe, expect, it } from 'vitest';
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
// implementation/agent-team-utilization.json (claude/agentTeamUtilization.ts),
// mirroring agentInvocations.integration.test.ts's direct-call style.

const MISSING_MANIFEST_PROJECT_ID = 'test-agent-team-utilization-missing-manifest';
const MALFORMED_MANIFEST_PROJECT_ID = 'test-agent-team-utilization-malformed-manifest';
const WITH_MANIFEST_PROJECT_ID = 'test-agent-team-utilization-with-manifest';
const LOOP_ID = 'loop-0001';

// --- Message-building helpers, mirroring agentInvocations.integration.test.ts ---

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
  await createProject({ name: projectId, description: 'Agent team utilization fixture.' });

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

/** Delegates to a single subagent before completing. */
const makeDelegatingQueryFn = (): QueryFn =>
  async function* fakeDelegating({ options }) {
    const sessionId = 'fake-delegating';
    yield systemInit(sessionId, options?.cwd ?? '');
    yield assistantToolUse(sessionId, 'Agent', {
      subagent_type: 'test-writer',
      description: 'Write tests for the fixture.',
    });
    await callSdkTool(options!.mcpServers!.submissions as any, MARK_IMPLEMENTATION_COMPLETE_TOOL, completion);
    yield assistantToolUse(sessionId, MARK_IMPLEMENTATION_COMPLETE_MCP_NAME, completion);
    yield resultSuccess(sessionId, 0.02);
  };

/**
 * Delegates to a single subagent, then corrupts the manifest file *during*
 * the run before completing. `assembleImplementationContext` already reads
 * (and unprotectedly parses) the manifest before `client.run` is ever
 * invoked — a pre-existing, out-of-scope gap in contextAssembly.ts — so
 * corrupting the file here, after that read has already succeeded, is what
 * lets this test reach and exercise the *new*, defensive manifest read added
 * to implementation.ts (which runs only after a successful completion) in
 * isolation, without needing to touch contextAssembly.ts.
 */
const makeDelegatingThenCorruptingQueryFn = (manifestPath: string): QueryFn =>
  async function* fakeDelegatingThenCorrupting({ options }) {
    const sessionId = 'fake-delegating-then-corrupting';
    yield systemInit(sessionId, options?.cwd ?? '');
    yield assistantToolUse(sessionId, 'Agent', {
      subagent_type: 'test-writer',
      description: 'Write tests for the fixture.',
    });
    await fs.writeFile(manifestPath, '{ not valid json', 'utf8');
    await callSdkTool(options!.mcpServers!.submissions as any, MARK_IMPLEMENTATION_COMPLETE_TOOL, completion);
    yield assistantToolUse(sessionId, MARK_IMPLEMENTATION_COMPLETE_MCP_NAME, completion);
    yield resultSuccess(sessionId, 0.02);
  };

describe('Implementation stage writes implementation/agent-team-utilization.json', () => {
  afterAll(async () => {
    await fs.rm(paths.projectDir(MISSING_MANIFEST_PROJECT_ID), { recursive: true, force: true });
    await fs.rm(paths.projectDir(MALFORMED_MANIFEST_PROJECT_ID), { recursive: true, force: true });
    await fs.rm(paths.projectDir(WITH_MANIFEST_PROJECT_ID), { recursive: true, force: true });
  });

  it('does not throw and writes proposedAgents: [] when the staged manifest is missing', async () => {
    await setUpProject(MISSING_MANIFEST_PROJECT_ID);
    const handler = new ImplementationStageHandler(new ClaudeClient(makeDelegatingQueryFn()));

    const ctx: StageRunContext = {
      projectId: MISSING_MANIFEST_PROJECT_ID,
      loopId: LOOP_ID,
      stage: 'IMPLEMENTATION',
    };
    await expect(handler.run(ctx)).resolves.toBeDefined();

    const raw = await fs.readFile(
      paths.implementationAgentTeamUtilizationPath(MISSING_MANIFEST_PROJECT_ID, LOOP_ID),
      'utf8',
    );
    const utilization = JSON.parse(raw);
    expect(utilization.proposedAgents).toEqual([]);
    expect(utilization.utilizationRate).toBe(0);
    expect(utilization.unexpectedInvocations).toEqual(['test-writer']);
  });

  it('does not throw and writes proposedAgents: [] when the staged manifest fails to parse at read time', async () => {
    await setUpProject(MALFORMED_MANIFEST_PROJECT_ID);
    await fs.mkdir(paths.agentTeamDir(MALFORMED_MANIFEST_PROJECT_ID, LOOP_ID), { recursive: true });
    // Starts out well-formed so assembleImplementationContext's own (unrelated,
    // pre-existing, unprotected) manifest read succeeds before the model turn
    // begins — see makeDelegatingThenCorruptingQueryFn's doc comment.
    const manifestPath = paths.agentTeamManifestPath(MALFORMED_MANIFEST_PROJECT_ID, LOOP_ID);
    await fs.writeFile(
      manifestPath,
      JSON.stringify({
        orchestrationNotes: '',
        agents: [{ name: 'test-writer', description: 'Writes tests.', rationale: 'Needed for coverage.' }],
        openQuestions: [],
      }),
      'utf8',
    );
    const handler = new ImplementationStageHandler(
      new ClaudeClient(makeDelegatingThenCorruptingQueryFn(manifestPath)),
    );

    const ctx: StageRunContext = {
      projectId: MALFORMED_MANIFEST_PROJECT_ID,
      loopId: LOOP_ID,
      stage: 'IMPLEMENTATION',
    };
    await expect(handler.run(ctx)).resolves.toBeDefined();

    const raw = await fs.readFile(
      paths.implementationAgentTeamUtilizationPath(MALFORMED_MANIFEST_PROJECT_ID, LOOP_ID),
      'utf8',
    );
    const utilization = JSON.parse(raw);
    expect(utilization.proposedAgents).toEqual([]);
    expect(utilization.utilizationRate).toBe(0);
    expect(utilization.unexpectedInvocations).toEqual(['test-writer']);
  });

  it('reads proposed agent names from a well-formed staged manifest', async () => {
    await setUpProject(WITH_MANIFEST_PROJECT_ID);
    await fs.mkdir(paths.agentTeamDir(WITH_MANIFEST_PROJECT_ID, LOOP_ID), { recursive: true });
    await fs.writeFile(
      paths.agentTeamManifestPath(WITH_MANIFEST_PROJECT_ID, LOOP_ID),
      JSON.stringify({
        orchestrationNotes: '',
        agents: [
          { name: 'test-writer', description: 'Writes tests.', rationale: 'Needed for coverage.' },
          { name: 'code-reviewer', description: 'Reviews code.', rationale: 'Needed for quality.' },
        ],
        openQuestions: [],
      }),
      'utf8',
    );
    const handler = new ImplementationStageHandler(new ClaudeClient(makeDelegatingQueryFn()));

    const ctx: StageRunContext = {
      projectId: WITH_MANIFEST_PROJECT_ID,
      loopId: LOOP_ID,
      stage: 'IMPLEMENTATION',
    };
    await handler.run(ctx);

    const raw = await fs.readFile(
      paths.implementationAgentTeamUtilizationPath(WITH_MANIFEST_PROJECT_ID, LOOP_ID),
      'utf8',
    );
    const utilization = JSON.parse(raw);
    expect(utilization.proposedAgents).toEqual(['test-writer', 'code-reviewer']);
    expect(utilization.invokedAgents).toEqual(['test-writer']);
    expect(utilization.unusedAgents).toEqual(['code-reviewer']);
    expect(utilization.unexpectedInvocations).toEqual([]);
    expect(utilization.utilizationRate).toBeCloseTo(0.5);
  });
});
