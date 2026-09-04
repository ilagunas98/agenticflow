import fs from 'node:fs/promises';
import simpleGit from 'simple-git';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { McpSdkServerConfigWithInstance } from '@anthropic-ai/claude-agent-sdk';
import { ClaudeClient, ClaudeQueryFailedError, type QueryFn } from '../src/claude/client.js';
import {
  SUBMIT_SUGGESTIONS_MCP_NAME,
  SUBMIT_SUGGESTIONS_TOOL,
} from '../src/claude/tools/submissionTools.js';
import { config } from '../src/config.js';
import { eventBus, type PipelineEvent } from '../src/events/bus.js';
import { listIdeationEntries } from '../src/projects/ideationStore.js';
import * as paths from '../src/projects/paths.js';
import { createProject } from '../src/projects/projectStore.js';
import { suggestionsSubmissionSchema } from '../src/projects/schemas.js';
import { logger } from '../src/utils/logger.js';
import { readLastScannedCommit } from '../src/watcher/repoScanner.js';
import {
  getSuggestionGenerator,
  registerSuggestionGenerator,
  SuggestionGenerator,
  triggerSuggestionScan,
} from '../src/watcher/suggestionGenerator.js';
import { callSdkTool } from './testHelpers.js';

// Unit-level coverage for watcher/suggestionGenerator.ts: SuggestionGenerator.run()
// and the fire-and-forget triggerSuggestionScan() wrapper. suggestions.integration.test.ts
// already covers plain success / marker-scoping / skip-when-nothing-new against a real
// SuggestionGenerator instance directly -- this file does not repeat that wholesale. It
// instead exercises the fixture idioms in isolation and adds coverage that file doesn't:
// the SDK-non-success-result failure mode, the "ends without calling the tool" resolve
// (not reject) asymmetry, and the triggerSuggestionScan wrapper itself, which is
// currently untested anywhere else in the suite.
//
// This file owns its own project id under test/.tmp-data and cleans up in afterAll.
// Never wipes the shared DATA_DIR.

const PROJECT_ID = 'test-suggestion-gen-unit';

// --- Message/fixture helpers, mirroring commitMessageGenerator.test.ts ---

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

beforeAll(async () => {
  // Clean any stale fixture from a previous run.
  await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });

  await createProject({ name: 'Test Suggestion Gen Unit', description: 'fixture' });

  // Commit at least one file into code/ so scanRepo has real history to work with.
  await commitInCode('feat: add starter file', 'starter.txt', 'starter v1\n');
});

afterAll(async () => {
  await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
});

async function commitInCode(message: string, fileName: string, content: string): Promise<void> {
  const codeDir = paths.codeDir(PROJECT_ID);
  await fs.writeFile(`${codeDir}/${fileName}`, content, 'utf8');
  const git = simpleGit(codeDir);
  await git.add(fileName);
  await git.commit(message);
}

// --- Helper: build a fake QueryFn for the suggestion generator ---

const makeSuggestionsQueryFn = (
  suggestions: Array<{ title: string; body: string; rationale: string }>,
  onPrompt?: (prompt: string, options: unknown) => void,
): QueryFn =>
  async function* fakeSuggestions({ prompt, options }) {
    const sessionId = 'fake-suggestions';
    onPrompt?.(prompt, options);
    yield systemInit(sessionId, options?.cwd ?? '');
    const parsed = suggestionsSubmissionSchema.parse({ suggestions });
    yield assistantToolUse(sessionId, SUBMIT_SUGGESTIONS_MCP_NAME, parsed);
    // Call the real MCP tool handler via callSdkTool so the capture callback fires.
    await callSdkTool(
      options!.mcpServers!.submissions as McpSdkServerConfigWithInstance,
      SUBMIT_SUGGESTIONS_TOOL,
      parsed,
    );
    yield resultSuccess(sessionId);
  };

// --- Bounded-poll wait helper, mirroring remoteAutoPush.integration.test.ts's waitForLastPush ---

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('timed out waiting for condition');
}

describe('suggestion generator: watcher/suggestionGenerator.ts', () => {
  // ---- 1. Registration seam ----

  describe('registerSuggestionGenerator / getSuggestionGenerator', () => {
    it('round-trips a registered generator', () => {
      const prior = getSuggestionGenerator();
      const generator = new SuggestionGenerator(new ClaudeClient(makeSuggestionsQueryFn([])));
      registerSuggestionGenerator(generator);
      try {
        expect(getSuggestionGenerator()).toBe(generator);
      } finally {
        // Unconditionally restore, even when `prior` is undefined -- see
        // commitMessageGenerator.test.ts's comment on this pattern.
        registerSuggestionGenerator(prior as unknown as SuggestionGenerator);
      }
    });
  });

  // ---- 2. Success path ----

  it('records ideation entries and advances the scan marker on success', async () => {
    let seenPrompt = '';
    let seenOptions: any;
    const generator = new SuggestionGenerator(
      new ClaudeClient(
        makeSuggestionsQueryFn(
          [
            {
              title: 'Add tests for starter',
              body: 'starter.txt landed with no coverage. Add a test that asserts its contents.',
              rationale: 'The feat: add starter file commit introduced starter.txt untested.',
            },
          ],
          (prompt, options) => {
            seenPrompt = prompt;
            seenOptions = options;
          },
        ),
      ),
    );

    const result = await generator.run(PROJECT_ID);

    expect(result.scanned).toBe(true);
    expect(result.suggestions).toBe(1);

    const entries = await listIdeationEntries(PROJECT_ID);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.source).toBe('suggestion');
    expect(entries[0]!.status).toBe('pending');
    expect(entries[0]!.body).toContain('Why this was suggested');

    expect(await readLastScannedCommit(PROJECT_ID)).toBe(result.headSha);

    // Read-only tool config.
    expect(seenOptions.disallowedTools).toContain('Write');
    expect(seenOptions.disallowedTools).toContain('Edit');
    expect(seenOptions.disallowedTools).toContain('Bash');
    expect(seenOptions.disallowedTools).toContain('NotebookEdit');
    expect(seenOptions.permissionMode).toBe('dontAsk');
    expect(seenOptions.cwd).toBe(paths.codeDir(PROJECT_ID));
    expect(seenOptions.model).toBe(config.suggestionsModel);

    // The system prompt carries the project name (static per-project framing);
    // the user prompt carries the volatile commit list/diff-stat.
    expect(seenOptions.systemPrompt).toContain('Test Suggestion Gen Unit');
    expect(seenPrompt).toContain('feat: add starter file');
  });

  // ---- 3. Failure: thrown error from the query fn ----

  it('rejects and leaves the scan marker untouched when the query fn throws', async () => {
    await commitInCode('feat: widget two', 'widget-two.txt', 'widget two\n');
    const before = await readLastScannedCommit(PROJECT_ID);
    const entriesBefore = await listIdeationEntries(PROJECT_ID);

    const generator = new SuggestionGenerator(
      new ClaudeClient(async function* () {
        throw new Error('SDK blew up');
      } as QueryFn),
    );

    await expect(generator.run(PROJECT_ID)).rejects.toThrow('SDK blew up');

    expect(await readLastScannedCommit(PROJECT_ID)).toBe(before);
    expect(await listIdeationEntries(PROJECT_ID)).toHaveLength(entriesBefore.length);
  });

  // ---- 4. Failure: SDK non-success result subtype ----

  it('rejects with ClaudeQueryFailedError on a non-success result subtype', async () => {
    const before = await readLastScannedCommit(PROJECT_ID);

    const generator = new SuggestionGenerator(
      new ClaudeClient(async function* ({ options }) {
        yield systemInit('fail-turns', options?.cwd ?? '');
        yield resultFailure('fail-turns', 'error_max_turns');
      } as QueryFn),
    );

    await expect(generator.run(PROJECT_ID)).rejects.toThrow(ClaudeQueryFailedError);

    try {
      await generator.run(PROJECT_ID);
    } catch (err) {
      expect(err).toBeInstanceOf(ClaudeQueryFailedError);
      expect((err as ClaudeQueryFailedError).subtype).toBe('error_max_turns');
    }

    expect(await readLastScannedCommit(PROJECT_ID)).toBe(before);
  });

  // ---- 5. Ends without calling submit_suggestions: resolves, does not throw ----
  //
  // Unlike CommitMessageGenerator.generate() (which throws when Claude ends without
  // calling its tool -- see commitMessageGenerator.test.ts), SuggestionGenerator.run()
  // has no such check: it treats an empty `captured` the same as an explicit empty
  // submission. This is a real, documented asymmetry between the two generators, not
  // an oversight in this test.

  it('resolves with 0 suggestions (does not throw) when Claude ends without calling the tool', async () => {
    await commitInCode('feat: widget three', 'widget-three.txt', 'widget three\n');
    const entriesBefore = await listIdeationEntries(PROJECT_ID);

    const generator = new SuggestionGenerator(
      new ClaudeClient(async function* ({ options }) {
        yield systemInit('no-tool', options?.cwd ?? '');
        yield resultSuccess('no-tool');
      } as QueryFn),
    );

    let seenEvent: PipelineEvent | undefined;
    const unsubscribe = eventBus.subscribe(PROJECT_ID, (event) => {
      if (event.type === 'suggestions_ready') seenEvent = event;
    });

    let result;
    try {
      result = await generator.run(PROJECT_ID);
    } finally {
      unsubscribe();
    }

    expect(result.scanned).toBe(true);
    expect(result.suggestions).toBe(0);
    expect(await listIdeationEntries(PROJECT_ID)).toHaveLength(entriesBefore.length);
    // Scan marker DOES advance even though no suggestions were captured.
    expect(await readLastScannedCommit(PROJECT_ID)).toBe(result.headSha);

    expect(seenEvent?.data).toMatchObject({ count: 0 });
  });

  // ---- 6. triggerSuggestionScan: never blocks the pipeline ----

  describe('triggerSuggestionScan', () => {
    afterEach(() => {
      vi.restoreAllMocks();
      registerSuggestionGenerator(undefined as unknown as SuggestionGenerator);
    });

    it('returns synchronously without throwing and never invokes a generator when none is registered', () => {
      registerSuggestionGenerator(undefined as unknown as SuggestionGenerator);
      expect(() => triggerSuggestionScan(PROJECT_ID)).not.toThrow();
    });

    it('never invokes run() when the project does not exist', async () => {
      let called = false;
      const fakeGenerator = {
        run: async () => {
          called = true;
          return { scanned: true, suggestions: 0 };
        },
      } as unknown as SuggestionGenerator;
      registerSuggestionGenerator(fakeGenerator);

      expect(() => triggerSuggestionScan('does-not-exist')).not.toThrow();

      // Give the fire-and-forget IIFE a bounded window to (not) run.
      await new Promise((r) => setTimeout(r, 100));
      expect(called).toBe(false);
    });

    it.each([
      {
        name: 'thrown error',
        makeGenerator: () =>
          new SuggestionGenerator(
            new ClaudeClient(async function* () {
              throw new Error('SDK exploded');
            } as QueryFn),
          ),
        expectWarn: true,
      },
      {
        name: 'SDK non-success result (error_max_turns)',
        makeGenerator: () =>
          new SuggestionGenerator(
            new ClaudeClient(async function* ({ options }) {
              yield systemInit('fail', options?.cwd ?? '');
              yield resultFailure('fail', 'error_max_turns');
            } as QueryFn),
          ),
        expectWarn: true,
      },
      {
        name: 'ends without tool call',
        makeGenerator: () =>
          new SuggestionGenerator(
            new ClaudeClient(async function* ({ options }) {
              yield systemInit('no-tool', options?.cwd ?? '');
              yield resultSuccess('no-tool');
            } as QueryFn),
          ),
        expectWarn: false,
      },
      {
        name: 'success',
        makeGenerator: () => new SuggestionGenerator(new ClaudeClient(makeSuggestionsQueryFn([]))),
        expectWarn: false,
      },
    ])(
      'never throws synchronously and warns only on a rejecting run(): $name',
      async ({ makeGenerator, expectWarn }) => {
        await commitInCode(`chore: trigger fixture ${Date.now()}`, `trigger-${Date.now()}.txt`, 'x\n');
        const before = await readLastScannedCommit(PROJECT_ID);

        const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => undefined as any);
        const generator = makeGenerator();
        registerSuggestionGenerator(generator);

        expect(() => triggerSuggestionScan(PROJECT_ID)).not.toThrow();

        // Poll for the fire-and-forget IIFE to settle: either the marker moved
        // on (success paths) or the warn spy recorded the failure (reject paths).
        await waitFor(async () => {
          if (expectWarn) return warnSpy.mock.calls.length > 0;
          const after = await readLastScannedCommit(PROJECT_ID);
          return after !== before;
        });

        // Give any remaining microtasks a moment to flush before asserting warn count.
        await new Promise((r) => setTimeout(r, 50));

        if (expectWarn) {
          expect(warnSpy).toHaveBeenCalledTimes(1);
        } else {
          expect(warnSpy).not.toHaveBeenCalled();
        }
      },
    );
  });
});
