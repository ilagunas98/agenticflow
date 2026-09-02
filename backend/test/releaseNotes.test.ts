import { describe, expect, it } from 'vitest';
import { ClaudeClient, ClaudeQueryFailedError, type QueryFn } from '../src/claude/client.js';
import {
  buildReleaseNotes,
  formatReleaseNotes,
  mechanicalReleaseNotes,
  ReleaseNotesGenerator,
} from '../src/claude/releaseNotesGenerator.js';
import { SUBMIT_RELEASE_NOTES_MCP_NAME, SUBMIT_RELEASE_NOTES_TOOL } from '../src/claude/tools/submissionTools.js';
import { releaseNotesSubmissionSchema } from '../src/projects/schemas.js';
import type { UpdateCommit } from '../src/update/updateChecker.js';

// Covers claude/releaseNotesGenerator.ts. The behaviour that matters is the
// fallback: patch notes are decoration on an update, so nothing here may ever
// throw into the update flow. Every Claude call is stubbed — this file never
// spawns a subprocess.

const COMMITS: UpdateCommit[] = [
  {
    sha: 'a'.repeat(40),
    shortSha: 'aaaaaaa',
    subject: 'Add a suggestion inbox',
    body: 'Lets the watcher file work for later.',
    author: 'Dev',
    date: '2026-08-01T10:00:00Z',
  },
  {
    sha: 'b'.repeat(40),
    shortSha: 'bbbbbbb',
    subject: 'Fix the review gate rewind',
    body: '',
    author: 'Dev',
    date: '2026-08-02T10:00:00Z',
  },
];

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

const makeNotesQueryFn = (
  submission: unknown,
  onPrompt?: (prompt: string, options: unknown) => void,
): QueryFn =>
  async function* fakeNotes({ prompt, options }) {
    const sessionId = 'fake-notes';
    onPrompt?.(prompt, options);
    yield systemInit(sessionId, options?.cwd ?? '');
    const parsed = releaseNotesSubmissionSchema.parse(submission);
    yield assistantToolUse(sessionId, SUBMIT_RELEASE_NOTES_MCP_NAME, parsed);
    await callSubmissionTool(options, SUBMIT_RELEASE_NOTES_TOOL, parsed);
    yield resultSuccess(sessionId);
  };

describe('release notes: claude/releaseNotesGenerator.ts', () => {
  it('renders every commit subject in the mechanical fallback', () => {
    const notes = mechanicalReleaseNotes(COMMITS);

    expect(notes.generated).toBe(false);
    expect(notes.markdown).toContain('Add a suggestion inbox');
    expect(notes.markdown).toContain('Fix the review gate rewind');
    expect(notes.markdown).toContain('2 commits');
  });

  it('renders a Claude summary as readable markdown', () => {
    const markdown = formatReleaseNotes({
      summary: 'Adds an inbox and fixes rewinding.',
      highlights: [{ title: 'Suggestion inbox', detail: 'The watcher can now file work for later.' }],
      breaking: ['The rewind API changed shape.'],
    });

    expect(markdown).toContain('Adds an inbox and fixes rewinding.');
    expect(markdown).toContain('Suggestion inbox');
    expect(markdown).toContain('The watcher can now file work for later.');
    expect(markdown).toContain('The rewind API changed shape.');
  });

  it('summarises the incoming commits when Claude answers', async () => {
    const generator = new ReleaseNotesGenerator(
      new ClaudeClient(
        makeNotesQueryFn({
          summary: 'One new feature and one fix.',
          highlights: [{ title: 'Suggestion inbox', detail: 'Watcher output now lands in ideation.' }],
        }),
      ),
    );

    const notes = await generator.generate({ repoPath: process.cwd(), commits: COMMITS, diffStat: '' });

    expect(notes.generated).toBe(true);
    expect(notes.markdown).toContain('One new feature and one fix.');
    expect(notes.markdown).toContain('Suggestion inbox');
  });

  it('sends the commit subjects and bodies to Claude, and runs read-only', async () => {
    let seenPrompt = '';
    let seenOptions: any;
    const generator = new ReleaseNotesGenerator(
      new ClaudeClient(
        makeNotesQueryFn({ summary: 's', highlights: [] }, (prompt, options) => {
          seenPrompt = prompt;
          seenOptions = options;
        }),
      ),
    );

    await generator.generate({ repoPath: process.cwd(), commits: COMMITS, diffStat: '1 file changed' });

    expect(seenPrompt).toContain('Add a suggestion inbox');
    expect(seenPrompt).toContain('Lets the watcher file work for later.');
    expect(seenPrompt).toContain('1 file changed');
    expect(seenOptions.disallowedTools).toContain('Write');
    expect(seenOptions.disallowedTools).toContain('Bash');
    expect(seenOptions.permissionMode).toBe('dontAsk');
  });

  it('falls back to the commit list when Claude ends without calling the tool', async () => {
    const generator = new ReleaseNotesGenerator(
      new ClaudeClient(async function* ({ options }) {
        yield systemInit('no-tool', options?.cwd ?? '');
        yield resultSuccess('no-tool');
      } as QueryFn),
    );

    const notes = await buildReleaseNotes({ repoPath: process.cwd(), commits: COMMITS, diffStat: '' }, generator);

    expect(notes.generated).toBe(false);
    expect(notes.markdown).toContain('Add a suggestion inbox');
  });

  it('falls back to the commit list when the Claude call throws', async () => {
    const generator = new ReleaseNotesGenerator(
      new ClaudeClient(async function* () {
        throw new Error('SDK blew up');
      } as QueryFn),
    );

    const notes = await buildReleaseNotes({ repoPath: process.cwd(), commits: COMMITS, diffStat: '' }, generator);

    expect(notes.generated).toBe(false);
    expect(notes.markdown).toContain('Fix the review gate rewind');
  });

  it('falls back to the commit list when no generator is registered at all', async () => {
    const notes = await buildReleaseNotes({ repoPath: process.cwd(), commits: COMMITS, diffStat: '' }, undefined);

    expect(notes.generated).toBe(false);
    expect(notes.markdown).toContain('Add a suggestion inbox');
  });

  // ---- SDK-reported non-success result (turn-cap stand-in for "timeout") ----
  // There is no wall-clock timeout in ClaudeClient.run(); the closest real
  // analogue is the SDK reporting a non-success result subtype like
  // 'error_max_turns'. This test uses that subtype as a stand-in for "timeout".

  it('rejects with ClaudeQueryFailedError on a non-success SDK result', async () => {
    const generator = new ReleaseNotesGenerator(
      new ClaudeClient(async function* ({ options }) {
        yield systemInit('fail-turns', options?.cwd ?? '');
        yield resultFailure('fail-turns', 'error_max_turns');
      } as QueryFn),
    );

    await expect(
      generator.generate({ repoPath: process.cwd(), commits: COMMITS, diffStat: '' }),
    ).rejects.toThrow(ClaudeQueryFailedError);
  });

  it('falls back to the commit list on a non-success SDK result via buildReleaseNotes', async () => {
    // Stands in for "timeout" since no wall-clock timeout exists in ClaudeClient.run().
    const generator = new ReleaseNotesGenerator(
      new ClaudeClient(async function* ({ options }) {
        yield systemInit('fail-turns', options?.cwd ?? '');
        yield resultFailure('fail-turns', 'error_max_turns');
      } as QueryFn),
    );

    const notes = await buildReleaseNotes({ repoPath: process.cwd(), commits: COMMITS, diffStat: '' }, generator);

    expect(notes.generated).toBe(false);
    expect(notes.markdown).toContain('Add a suggestion inbox');
    expect(notes.markdown).toContain('Fix the review gate rewind');
  });

  // ---- "never throws" property test ----

  it.each([
    {
      name: 'thrown error',
      makeGenerator: () =>
        new ReleaseNotesGenerator(
          new ClaudeClient(async function* () {
            throw new Error('SDK exploded');
          } as QueryFn),
        ),
    },
    {
      name: 'ends without tool call',
      makeGenerator: () =>
        new ReleaseNotesGenerator(
          new ClaudeClient(async function* ({ options }) {
            yield systemInit('no-tool', options?.cwd ?? '');
            yield resultSuccess('no-tool');
          } as QueryFn),
        ),
    },
    {
      name: 'SDK non-success result (error_max_turns)',
      makeGenerator: () =>
        new ReleaseNotesGenerator(
          // Stands in for "timeout" since no wall-clock timeout exists in ClaudeClient.run().
          new ClaudeClient(async function* ({ options }) {
            yield systemInit('fail', options?.cwd ?? '');
            yield resultFailure('fail', 'error_max_turns');
          } as QueryFn),
        ),
    },
    {
      name: 'no generator registered',
      makeGenerator: () => undefined,
    },
  ])('buildReleaseNotes never throws: $name', async ({ makeGenerator }) => {
    const generator = makeGenerator();
    // Must resolve, not reject.
    const notes = await buildReleaseNotes(
      { repoPath: process.cwd(), commits: COMMITS, diffStat: '' },
      generator,
    );
    expect(notes.generated).toBe(false);
    expect(notes.markdown.length).toBeGreaterThan(0);
  });
});
