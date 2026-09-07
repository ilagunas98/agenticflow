import fs from 'node:fs/promises';
import simpleGit from 'simple-git';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ClaudeClient, type QueryFn } from '../src/claude/client.js';
import {
  SUBMIT_BUG_REPORTS_MCP_NAME,
  SUBMIT_BUG_REPORTS_TOOL,
} from '../src/claude/tools/submissionTools.js';
import { listIdeationEntries } from '../src/projects/ideationStore.js';
import * as paths from '../src/projects/paths.js';
import { createProject } from '../src/projects/projectStore.js';
import { bugReportsSubmissionSchema } from '../src/projects/schemas.js';
import { BugHuntAlreadyRunningError, BugHuntGeneratorImpl } from '../src/watcher/bugHuntGenerator.js';

// Modeled directly on test/suggestions.integration.test.ts's pattern (see that
// file's own header comment) — a fake QueryFn stands in for the real,
// read-only Claude call and drives the in-process submit_bug_reports MCP
// server the generator built, exactly the way the real SDK's tool dispatch
// would.

const PROJECT_ID = 'test-bug-hunt-app';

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
    result: 'done',
    stop_reason: 'tool_use',
    total_cost_usd: 0.003,
    usage: {},
    modelUsage: {},
    permission_denials: [],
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

async function callSubmissionTool(options: unknown, toolName: string, args: unknown): Promise<void> {
  const server = (options as any)?.mcpServers?.submissions;
  const registered = server?.instance?._registeredTools?.[toolName];
  if (!registered) throw new Error(`test setup error: no registered tool named ${toolName}`);
  await registered.handler(args, {});
}

const makeBugHuntQueryFn = (
  bugs: Array<{ title: string; description: string; trigger: string }>,
  onPrompt?: (prompt: string, options: unknown) => void,
): QueryFn =>
  async function* fakeBugHunt({ prompt, options }) {
    const sessionId = 'fake-bug-hunt';
    onPrompt?.(prompt, options);
    yield systemInit(sessionId, options?.cwd ?? '');

    const submission = bugReportsSubmissionSchema.parse({ bugs });
    yield assistantToolUse(sessionId, SUBMIT_BUG_REPORTS_MCP_NAME, submission);
    await callSubmissionTool(options, SUBMIT_BUG_REPORTS_TOOL, submission);

    yield resultSuccess(sessionId);
  };

async function commitInCode(message: string, fileName: string, content: string): Promise<void> {
  const codeDir = paths.codeDir(PROJECT_ID);
  await fs.writeFile(`${codeDir}/${fileName}`, content, 'utf8');
  const git = simpleGit(codeDir);
  await git.add(fileName);
  await git.commit(message);
}

describe('Bug Hunt generator: watcher/bugHuntGenerator.ts', () => {
  beforeAll(async () => {
    await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
    await createProject({ name: 'Test Bug Hunt App', description: 'Bug Hunt fixture.' });
  });

  afterAll(async () => {
    await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
  });

  it('skips the scan entirely when code/ has no commits yet', async () => {
    let called = false;
    const generator = new BugHuntGeneratorImpl(
      new ClaudeClient(makeBugHuntQueryFn([], () => {
        called = true;
      })),
    );
    await generator.run(PROJECT_ID);
    expect(called).toBe(false);
    expect(await listIdeationEntries(PROJECT_ID)).toHaveLength(0);
  });

  it('turns submitted findings into kind:"bug", source:"bug_hunt" ideation entries and bookkeeping files', async () => {
    await commitInCode('feat: add a scheduler', 'scheduler.txt', 'v1\n');

    let seenOptions: any;
    const generator = new BugHuntGeneratorImpl(
      new ClaudeClient(
        makeBugHuntQueryFn(
          [
            {
              title: 'Race condition in the scheduler tick',
              description: 'Two overlapping ticks can fire the same task twice.',
              trigger: 'A slow tick that runs past the next interval boundary.',
            },
          ],
          (_prompt, options) => {
            seenOptions = options;
          },
        ),
      ),
    );

    await generator.run(PROJECT_ID);

    expect(seenOptions.disallowedTools).toContain('Write');
    expect(seenOptions.disallowedTools).toContain('Bash');
    expect(seenOptions.permissionMode).toBe('dontAsk');
    expect(seenOptions.cwd).toBe(paths.codeDir(PROJECT_ID));

    const entries = await listIdeationEntries(PROJECT_ID);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.kind).toBe('bug');
    expect(entries[0]!.source).toBe('bug_hunt');
    expect(entries[0]!.status).toBe('pending');
    expect(entries[0]!.title).toBe('Race condition in the scheduler tick');
    expect(entries[0]!.body).toContain('Two overlapping ticks can fire the same task twice.');
    expect(entries[0]!.body).toContain('A slow tick that runs past the next interval boundary.');
    expect(entries[0]!.fileName).toContain('-bug-');

    const raw = await fs.readFile(paths.bugHuntRawJsonlPath(PROJECT_ID), 'utf8');
    expect(JSON.parse(raw.trim()).title).toBe('Race condition in the scheduler tick');

    const last = JSON.parse(await fs.readFile(paths.lastBugHuntPath(PROJECT_ID), 'utf8'));
    expect(last.bugsFound).toBe(1);
    expect(last.headSha).toBeTruthy();
  });

  it('records a run that finds nothing (bugsFound: 0), not a missing last-bug-hunt.json', async () => {
    const generator = new BugHuntGeneratorImpl(new ClaudeClient(makeBugHuntQueryFn([])));
    await generator.run(PROJECT_ID);

    const last = JSON.parse(await fs.readFile(paths.lastBugHuntPath(PROJECT_ID), 'utf8'));
    expect(last.bugsFound).toBe(0);
    // The one entry from the previous run is still the only one in the inbox.
    expect(await listIdeationEntries(PROJECT_ID)).toHaveLength(1);
  });

  it('includes previously-reported open bugs in the prompt so the model does not resubmit them', async () => {
    let seenPrompt = '';
    let seenOptions: any;
    const generator = new BugHuntGeneratorImpl(
      new ClaudeClient(
        makeBugHuntQueryFn([], (_prompt, options) => {
          seenOptions = options;
        }),
      ),
    );
    await generator.run(PROJECT_ID);
    seenPrompt = seenOptions.systemPrompt as string;
    expect(seenPrompt).toContain('Known open bugs');
    expect(seenPrompt).toContain('Race condition in the scheduler tick');
  });

  it('rejects a second concurrent run for the same project with BugHuntAlreadyRunningError, synchronously', async () => {
    let releaseFirst!: () => void;
    const blocker = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const blockingQueryFn: QueryFn = async function* blockingFn({ options }) {
      yield systemInit('blocked', options?.cwd ?? '');
      await blocker;
      const submission = bugReportsSubmissionSchema.parse({ bugs: [] });
      await callSubmissionTool(options, SUBMIT_BUG_REPORTS_TOOL, submission);
      yield resultSuccess('blocked');
    };
    const generator = new BugHuntGeneratorImpl(new ClaudeClient(blockingQueryFn));

    const firstRun = generator.run(PROJECT_ID);
    expect(() => generator.run(PROJECT_ID)).toThrow(BugHuntAlreadyRunningError);

    releaseFirst();
    await firstRun;

    // Now that the first run has finished, a new run is allowed again.
    const secondGenerator = new BugHuntGeneratorImpl(new ClaudeClient(makeBugHuntQueryFn([])));
    await expect(secondGenerator.run(PROJECT_ID)).resolves.toBeUndefined();
  });
});
