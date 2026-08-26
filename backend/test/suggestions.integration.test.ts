import fs from 'node:fs/promises';
import simpleGit from 'simple-git';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ClaudeClient, type QueryFn } from '../src/claude/client.js';
import {
  SUBMIT_SUGGESTIONS_MCP_NAME,
  SUBMIT_SUGGESTIONS_TOOL,
} from '../src/claude/tools/submissionTools.js';
import { listIdeationEntries } from '../src/projects/ideationStore.js';
import * as paths from '../src/projects/paths.js';
import { createProject } from '../src/projects/projectStore.js';
import { suggestionsSubmissionSchema } from '../src/projects/schemas.js';
import { markScanned, readLastScannedCommit, scanRepo } from '../src/watcher/repoScanner.js';
import { SuggestionGenerator } from '../src/watcher/suggestionGenerator.js';

const PROJECT_ID = 'test-suggestions-app';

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
    total_cost_usd: 0.002,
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

/**
 * Stands in for the real read-only Claude call. The SDK would route the
 * `submit_suggestions` tool_use into the in-process MCP server the generator
 * built; here we invoke that server's registered handler directly, which is the
 * capture callback the generator persists from.
 */
const makeSuggestionsQueryFn = (
  suggestions: Array<{ title: string; body: string; rationale: string }>,
  onPrompt?: (prompt: string, options: unknown) => void,
): QueryFn =>
  async function* fakeSuggestions({ prompt, options }) {
    const sessionId = 'fake-suggestions';
    onPrompt?.(prompt, options);
    yield systemInit(sessionId, options?.cwd ?? '');

    const submission = suggestionsSubmissionSchema.parse({ suggestions });
    yield assistantToolUse(sessionId, SUBMIT_SUGGESTIONS_MCP_NAME, submission);
    await callSubmissionTool(options, SUBMIT_SUGGESTIONS_TOOL, submission);

    yield resultSuccess(sessionId);
  };

/**
 * Reaches into the SDK MCP server the stage built and runs the named tool's
 * handler, standing in for the SDK's own tool dispatch.
 */
async function callSubmissionTool(options: unknown, toolName: string, args: unknown): Promise<void> {
  const server = (options as any)?.mcpServers?.submissions;
  const registered = server?.instance?._registeredTools?.[toolName];
  if (!registered) throw new Error(`test setup error: no registered tool named ${toolName}`);
  await registered.handler(args, {});
}

async function commitInCode(message: string, fileName: string, content: string): Promise<void> {
  const codeDir = paths.codeDir(PROJECT_ID);
  await fs.writeFile(`${codeDir}/${fileName}`, content, 'utf8');
  const git = simpleGit(codeDir);
  await git.add(fileName);
  await git.commit(message);
}

describe('Repo watcher: scanning code/ and generating ideation suggestions', () => {
  beforeAll(async () => {
    await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
    await createProject({ name: 'Test Suggestions App', description: 'Watcher fixture.' });
  });

  afterAll(async () => {
    await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
  });

  it('reports nothing to scan in a repo with no commits', async () => {
    expect(await scanRepo(PROJECT_ID)).toBeNull();
  });

  it('picks up new commits once code/ has history', async () => {
    await commitInCode('feat: add widget', 'widget.txt', 'widget v1\n');
    const scan = await scanRepo(PROJECT_ID);
    expect(scan).not.toBeNull();
    expect(scan!.commits.map((c) => c.message)).toContain('feat: add widget');
    expect(scan!.sinceSha).toBeUndefined(); // nothing scanned yet
  });

  it('turns a scan into pending ideation entries and advances the scan marker', async () => {
    const generator = new SuggestionGenerator(
      new ClaudeClient(
        makeSuggestionsQueryFn([
          {
            title: 'Add tests for widget',
            body: 'widget.txt landed with no coverage. Add a test that asserts its contents.',
            rationale: 'The feat: add widget commit introduced widget.txt untested.',
          },
        ]),
      ),
    );

    const result = await generator.run(PROJECT_ID);
    expect(result.scanned).toBe(true);
    expect(result.suggestions).toBe(1);

    const entries = await listIdeationEntries(PROJECT_ID);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.source).toBe('suggestion');
    expect(entries[0]!.status).toBe('pending');
    expect(entries[0]!.title).toBe('Add tests for widget');
    expect(entries[0]!.body).toContain('Why this was suggested');
    expect(entries[0]!.fileName).toContain('-suggestion-');
    expect(entries[0]!.fromCommits?.length).toBe(1);

    const raw = await fs.readFile(paths.suggestionsRawJsonlPath(PROJECT_ID), 'utf8');
    expect(JSON.parse(raw.trim()).title).toBe('Add tests for widget');

    expect(await readLastScannedCommit(PROJECT_ID)).toBe(result.headSha);
  });

  it('skips the Claude call entirely when nothing new has landed since the last scan', async () => {
    let called = false;
    const generator = new SuggestionGenerator(
      new ClaudeClient(makeSuggestionsQueryFn([], () => {
        called = true;
      })),
    );

    const result = await generator.run(PROJECT_ID);
    expect(result).toEqual({ scanned: false, suggestions: 0 });
    expect(called).toBe(false);
  });

  it('scopes the next scan to commits since the marker, and runs read-only', async () => {
    await commitInCode('fix: widget typo', 'widget.txt', 'widget v2\n');

    let seenOptions: any;
    const generator = new SuggestionGenerator(
      new ClaudeClient(
        makeSuggestionsQueryFn([], (_prompt, options) => {
          seenOptions = options;
        }),
      ),
    );
    await generator.run(PROJECT_ID);

    expect(seenOptions.disallowedTools).toContain('Write');
    expect(seenOptions.disallowedTools).toContain('Bash');
    expect(seenOptions.permissionMode).toBe('dontAsk');
    expect(seenOptions.cwd).toBe(paths.codeDir(PROJECT_ID));

    // An empty submission adds nothing to the inbox but still advances the marker.
    expect(await listIdeationEntries(PROJECT_ID)).toHaveLength(1);
  });

  it('re-examines the same commits if a scan errored before finishing', async () => {
    await commitInCode('feat: another widget', 'widget2.txt', 'widget2\n');
    const before = await readLastScannedCommit(PROJECT_ID);

    const failing = new SuggestionGenerator(
      new ClaudeClient(async function* () {
        throw new Error('SDK blew up');
      } as QueryFn),
    );
    await expect(failing.run(PROJECT_ID)).rejects.toThrow('SDK blew up');

    // Marker untouched, so the next run still sees these commits.
    expect(await readLastScannedCommit(PROJECT_ID)).toBe(before);
    expect((await scanRepo(PROJECT_ID))?.commits.map((c) => c.message)).toContain('feat: another widget');
  });

  it('markScanned pins the marker so a fresh scan sees nothing', async () => {
    const scan = await scanRepo(PROJECT_ID);
    await markScanned(PROJECT_ID, scan!.headSha);
    expect(await scanRepo(PROJECT_ID)).toBeNull();
  });
});
