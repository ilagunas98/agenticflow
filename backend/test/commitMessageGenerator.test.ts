import fs from 'node:fs/promises';
import path from 'node:path';
import simpleGit from 'simple-git';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ClaudeClient, ClaudeQueryFailedError, type QueryFn } from '../src/claude/client.js';
import {
  buildCommitMessage,
  CommitMessageGenerator,
  formatCommitMessage,
  mechanicalCommitMessage,
} from '../src/claude/commitMessageGenerator.js';
import {
  SUBMIT_COMMIT_MESSAGE_MCP_NAME,
  SUBMIT_COMMIT_MESSAGE_TOOL,
} from '../src/claude/tools/submissionTools.js';
import { commitMessageSubmissionSchema } from '../src/projects/schemas.js';
import * as paths from '../src/projects/paths.js';
import { createProject } from '../src/projects/projectStore.js';
import type { McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import { callSdkTool } from './testHelpers.js';

// Covers claude/commitMessageGenerator.ts. The behaviour that matters is the
// fallback: a commit message is decoration on a push, so `buildCommitMessage`
// must never throw. Every Claude call is stubbed -- this file never spawns a
// subprocess.
//
// This file owns its own project id under test/.tmp-data (see vitest.config.ts)
// and cleans up in afterAll. Never wipes the shared DATA_DIR.

const PROJECT_ID = 'test-commit-msg-gen';

// --- Message-building helpers, mirroring releaseNotes.test.ts ---

function systemInit(sessionId: string, cwd: string) {
  return {
    type: 'system',
    subtype: 'init',
    session_id: sessionId,
    cwd,
    tools: [],
    uuid: 'init',
    apiKeySource: 'none',
    mcp_servers: [],
    model: 'claude-test',
    permissionMode: 'dontAsk',
    slash_commands: [],
    output_style: 'default',
    agents: [],
  } as any;
}

function resultSuccess(sessionId: string) {
  return {
    type: 'result',
    subtype: 'success',
    session_id: sessionId,
    total_cost_usd: 0.001,
    num_turns: 1,
    result: 'done',
    duration_ms: 1,
    duration_api_ms: 1,
    is_error: false,
    uuid: 'result',
    permission_denials: [],
    usage: {},
  } as any;
}

/** A result message with a non-success subtype, which ClaudeClient.run() turns into ClaudeQueryFailedError. */
function resultFailure(sessionId: string, subtype: string) {
  return {
    type: 'result',
    subtype,
    session_id: sessionId,
    total_cost_usd: 0.005,
    num_turns: 3,
    result: '',
    duration_ms: 1,
    duration_api_ms: 1,
    is_error: true,
    uuid: 'result-fail',
    permission_denials: [],
    errors: [`Hit ${subtype}`],
    usage: {},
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

// --- Fixture project setup ---

let codeDir: string;
const FILES = ['hello.txt', 'world.txt'];

beforeAll(async () => {
  // Clean any stale fixture from a previous run.
  await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });

  await createProject({ name: 'Test Commit Msg Gen', description: 'fixture' });

  codeDir = paths.codeDir(PROJECT_ID);

  // Make one committed file so the repo has a HEAD.
  await fs.writeFile(path.join(codeDir, 'hello.txt'), 'hello\n', 'utf8');
  const git = simpleGit(codeDir);
  await git.add('hello.txt');
  await git.commit('initial commit');

  // Add one uncommitted change so `git diff HEAD` is non-trivial.
  await fs.writeFile(path.join(codeDir, 'hello.txt'), 'hello world\n', 'utf8');
  // Add a second untracked file.
  await fs.writeFile(path.join(codeDir, 'world.txt'), 'world\n', 'utf8');
});

afterAll(async () => {
  await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
});

// --- Helper: build a fake QueryFn for the commit-message generator ---

const makeCommitQueryFn = (
  submission: unknown,
  onPrompt?: (prompt: string, options: unknown) => void,
): QueryFn =>
  async function* fakeCommitMsg({ prompt, options }) {
    const sessionId = 'fake-commit';
    onPrompt?.(prompt, options);
    yield systemInit(sessionId, options?.cwd ?? '');
    const parsed = commitMessageSubmissionSchema.parse(submission);
    yield assistantToolUse(sessionId, SUBMIT_COMMIT_MESSAGE_MCP_NAME, parsed);
    // Call the real MCP tool handler via callSdkTool so the capture callback fires.
    await callSdkTool(
      options!.mcpServers!.submissions as McpSdkServerConfigWithInstance,
      SUBMIT_COMMIT_MESSAGE_TOOL,
      parsed,
    );
    yield resultSuccess(sessionId);
  };

// --- Tests ---

describe('commit message generator: claude/commitMessageGenerator.ts', () => {
  // ---- 1. Pure-function coverage ----

  describe('mechanicalCommitMessage', () => {
    it('renders a singular subject for 1 file', async () => {
      const msg = await mechanicalCommitMessage(codeDir, ['a.txt']);
      expect(msg).toContain('commit 1 uncommitted change from code/');
      expect(msg).toContain('- a.txt');
    });

    it('renders a plural subject for N files', async () => {
      const msg = await mechanicalCommitMessage(codeDir, ['a.txt', 'b.txt', 'c.txt']);
      expect(msg).toContain('commit 3 uncommitted changes from code/');
    });

    it('caps the file list at 20 and shows a "...and N more" trailer', async () => {
      const manyFiles = Array.from({ length: 25 }, (_, i) => `file-${i}.txt`);
      const msg = await mechanicalCommitMessage(codeDir, manyFiles);
      // Should contain the first 20.
      expect(msg).toContain('- file-0.txt');
      expect(msg).toContain('- file-19.txt');
      // Should NOT contain file-20.
      expect(msg).not.toContain('- file-20.txt');
      // Should show the overflow count.
      expect(msg).toContain('... and 5 more');
    });

    it('includes diff-stat output when the repo has a HEAD', async () => {
      const msg = await mechanicalCommitMessage(codeDir, FILES);
      // `git diff --stat HEAD` against our modified hello.txt should mention it.
      expect(msg).toContain('hello.txt');
    });

    it('does not throw in a repo with no commits (no HEAD)', async () => {
      // Create a temporary empty repo -- no HEAD to diff against.
      const emptyDir = path.resolve(codeDir, '..', '_empty-for-mechanical-test');
      await fs.mkdir(emptyDir, { recursive: true });
      await simpleGit(emptyDir).init();
      try {
        const msg = await mechanicalCommitMessage(emptyDir, ['new.txt']);
        expect(msg).toContain('commit 1 uncommitted change');
        expect(msg).toContain('- new.txt');
      } finally {
        await fs.rm(emptyDir, { recursive: true, force: true });
      }
    });
  });

  describe('formatCommitMessage', () => {
    it('joins subject and body with a blank line', () => {
      const msg = formatCommitMessage({ subject: 'add foo', body: '- detail one\n- detail two' });
      expect(msg).toBe('add foo\n\n- detail one\n- detail two');
    });

    it('strips a trailing period from the subject', () => {
      const msg = formatCommitMessage({ subject: 'add foo.', body: '' });
      expect(msg).toBe('add foo');
    });

    it('returns subject-only when body is empty', () => {
      const msg = formatCommitMessage({ subject: 'add foo', body: '' });
      expect(msg).toBe('add foo');
    });
  });

  // ---- 2. Success path ----

  it('returns a formatted commit message when Claude answers', async () => {
    const submission = { subject: 'update greeting to hello world', body: '- expanded hello.txt content' };
    const generator = new CommitMessageGenerator(
      new ClaudeClient(makeCommitQueryFn(submission)),
    );

    const msg = await generator.generate(PROJECT_ID, FILES);

    expect(msg).toBe(formatCommitMessage(submission));
    expect(msg).toContain('update greeting to hello world');
    expect(msg).toContain('expanded hello.txt content');
  });

  it('sends the file list and diff to Claude, and runs read-only', async () => {
    let seenPrompt = '';
    let seenOptions: any;
    const generator = new CommitMessageGenerator(
      new ClaudeClient(
        makeCommitQueryFn(
          { subject: 'x', body: '' },
          (prompt, options) => {
            seenPrompt = prompt;
            seenOptions = options;
          },
        ),
      ),
    );

    await generator.generate(PROJECT_ID, FILES);

    // Prompt should contain the file list.
    expect(seenPrompt).toContain('hello.txt');
    expect(seenPrompt).toContain('world.txt');
    // Options should enforce read-only.
    expect(seenOptions.disallowedTools).toContain('Write');
    expect(seenOptions.disallowedTools).toContain('Edit');
    expect(seenOptions.disallowedTools).toContain('Bash');
    expect(seenOptions.permissionMode).toBe('dontAsk');
  });

  // ---- 3. Failure: thrown error ----

  it('falls back to the mechanical message when the Claude call throws', async () => {
    const generator = new CommitMessageGenerator(
      new ClaudeClient(async function* () {
        throw new Error('SDK blew up');
      } as QueryFn),
    );

    const { registerCommitMessageGenerator, getCommitMessageGenerator } = await import(
      '../src/claude/commitMessageGenerator.js'
    );
    const prior = getCommitMessageGenerator();
    registerCommitMessageGenerator(generator);
    try {
      const msg = await buildCommitMessage(PROJECT_ID, codeDir, FILES);
      expect(msg).toContain('commit 2 uncommitted changes from code/');
    } finally {
      // Unconditionally restore, even when `prior` is undefined (no
      // generator was registered before this test). `if (prior)` would skip
      // that case, leaving this test's generator registered for every test
      // that runs after it in this file -- see repoMap.test.ts's
      // `registerRepoMapGenerator(undefined as unknown as RepoMapGenerator)`
      // for the established pattern this mirrors.
      registerCommitMessageGenerator(prior as unknown as CommitMessageGenerator);
    }
  });

  // ---- 4. Failure: ends without calling the tool ----

  it('rejects from generate() when Claude ends without calling the tool', async () => {
    const generator = new CommitMessageGenerator(
      new ClaudeClient(async function* ({ options }) {
        yield systemInit('no-tool', options?.cwd ?? '');
        yield resultSuccess('no-tool');
      } as QueryFn),
    );

    await expect(generator.generate(PROJECT_ID, FILES)).rejects.toThrow(
      /ended without calling submit_commit_message/,
    );
  });

  it('falls back from buildCommitMessage when Claude ends without calling the tool', async () => {
    const generator = new CommitMessageGenerator(
      new ClaudeClient(async function* ({ options }) {
        yield systemInit('no-tool', options?.cwd ?? '');
        yield resultSuccess('no-tool');
      } as QueryFn),
    );

    const { registerCommitMessageGenerator, getCommitMessageGenerator } = await import(
      '../src/claude/commitMessageGenerator.js'
    );
    const prior = getCommitMessageGenerator();
    registerCommitMessageGenerator(generator);
    try {
      const msg = await buildCommitMessage(PROJECT_ID, codeDir, FILES);
      expect(msg).toContain('commit 2 uncommitted changes from code/');
    } finally {
      // Unconditionally restore, even when `prior` is undefined -- see
      // the comment on the first occurrence of this pattern above.
      registerCommitMessageGenerator(prior as unknown as CommitMessageGenerator);
    }
  });

  // ---- 5. Failure: SDK-reported non-success result (turn-cap stand-in) ----
  // There is no wall-clock timeout in ClaudeClient.run(); the closest real
  // analogue is the SDK reporting a non-success result subtype like
  // 'error_max_turns'. This test uses that subtype as a stand-in for "timeout".

  it('throws ClaudeQueryFailedError on a non-success result subtype', async () => {
    const client = new ClaudeClient(async function* ({ options }) {
      yield systemInit('fail-turns', options?.cwd ?? '');
      yield resultFailure('fail-turns', 'error_max_turns');
    } as QueryFn);

    await expect(
      client.run({ prompt: 'test', options: { cwd: codeDir } }),
    ).rejects.toThrow(ClaudeQueryFailedError);
  });

  it('falls back from buildCommitMessage on a non-success SDK result', async () => {
    // Stands in for "timeout" since no wall-clock timeout exists in ClaudeClient.run().
    const generator = new CommitMessageGenerator(
      new ClaudeClient(async function* ({ options }) {
        yield systemInit('fail-turns', options?.cwd ?? '');
        yield resultFailure('fail-turns', 'error_max_turns');
      } as QueryFn),
    );

    const { registerCommitMessageGenerator, getCommitMessageGenerator } = await import(
      '../src/claude/commitMessageGenerator.js'
    );
    const prior = getCommitMessageGenerator();
    registerCommitMessageGenerator(generator);
    try {
      const msg = await buildCommitMessage(PROJECT_ID, codeDir, FILES);
      expect(msg).toContain('commit 2 uncommitted changes from code/');
    } finally {
      // Unconditionally restore, even when `prior` is undefined -- see
      // the comment on the first occurrence of this pattern above.
      registerCommitMessageGenerator(prior as unknown as CommitMessageGenerator);
    }
  });

  // ---- 6. No generator registered ----

  it('falls back to the mechanical message when no generator is registered', async () => {
    // buildCommitMessage reads getCommitMessageGenerator(), which returns
    // undefined only if nothing in this file left one registered. Reset
    // explicitly rather than relying on test order/cleanup elsewhere in this
    // file to have left it unset -- see the restore-pattern comment above.
    const { registerCommitMessageGenerator, getCommitMessageGenerator } = await import(
      '../src/claude/commitMessageGenerator.js'
    );
    registerCommitMessageGenerator(undefined as unknown as CommitMessageGenerator);
    expect(getCommitMessageGenerator()).toBeUndefined();

    const msg = await buildCommitMessage(PROJECT_ID, codeDir, FILES);

    expect(msg).toContain('commit 2 uncommitted changes from code/');
    expect(msg).toContain('hello.txt');
  });

  // ---- 7. "never throws" table test ----

  it.each([
    {
      name: 'thrown error',
      makeGenerator: () =>
        new CommitMessageGenerator(
          new ClaudeClient(async function* () {
            throw new Error('SDK exploded');
          } as QueryFn),
        ),
    },
    {
      name: 'ends without tool call',
      makeGenerator: () =>
        new CommitMessageGenerator(
          new ClaudeClient(async function* ({ options }) {
            yield systemInit('no-tool', options?.cwd ?? '');
            yield resultSuccess('no-tool');
          } as QueryFn),
        ),
    },
    {
      name: 'SDK non-success result (error_max_turns)',
      makeGenerator: () =>
        new CommitMessageGenerator(
          // Stands in for "timeout" since no wall-clock timeout exists in ClaudeClient.run().
          new ClaudeClient(async function* ({ options }) {
            yield systemInit('fail', options?.cwd ?? '');
            yield resultFailure('fail', 'error_max_turns');
          } as QueryFn),
        ),
    },
  ])('buildCommitMessage never throws: $name', async ({ makeGenerator }) => {
    const { registerCommitMessageGenerator, getCommitMessageGenerator } = await import(
      '../src/claude/commitMessageGenerator.js'
    );
    const prior = getCommitMessageGenerator();
    const generator = makeGenerator();
    registerCommitMessageGenerator(generator);
    try {
      // Must resolve, not reject.
      const msg = await buildCommitMessage(PROJECT_ID, codeDir, FILES);
      expect(typeof msg).toBe('string');
      expect(msg.length).toBeGreaterThan(0);
    } finally {
      // Unconditionally restore, even when `prior` is undefined -- see
      // the comment on the first occurrence of this pattern above.
      registerCommitMessageGenerator(prior as unknown as CommitMessageGenerator);
    }
  });
});
