import fs from 'node:fs/promises';
import simpleGit from 'simple-git';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ClaudeClient, type QueryFn } from '../src/claude/client.js';
import {
  SUBMIT_BUG_REPORTS_MCP_NAME,
  SUBMIT_BUG_REPORTS_TOOL,
} from '../src/claude/tools/submissionTools.js';
import { eventBus, type PipelineEvent } from '../src/events/bus.js';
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

// ---------------------------------------------------------------------------
// The `bug_hunt_ready` completion-signal contract.
//
// This event is the frontend's ONLY completion signal for an on-demand hunt
// (the route answers 202 and returns before the scan runs), so the invariant
// worth pinning is not "an event is published" but "exactly one event is
// published, on every terminal path, and never for a run the in-flight guard
// refused". A failure that published nothing left the UI spinning forever;
// a failure that published twice would make a re-triggering listener loop.
// ---------------------------------------------------------------------------

/** The `data` payload of a `bug_hunt_ready` event (bugHuntGenerator.ts's BugHuntOutcome). */
interface BugHuntEventData {
  ok: boolean;
  count: number;
  costUsd?: number;
  headSha?: string;
  skipped?: string;
  error?: string;
}

/**
 * Subscribes to one project's bus and collects only `bug_hunt_ready` events.
 * The returned `off` MUST be called (afterEach / try-finally): vitest runs
 * test files in parallel against one shared module-level eventBus, so a leaked
 * listener outlives its test and keeps firing for every later run.
 */
function captureBugHuntEvents(projectId: string): { seen: PipelineEvent[]; off: () => void } {
  const seen: PipelineEvent[] = [];
  const off = eventBus.subscribe(projectId, (e) => {
    if (e.type === 'bug_hunt_ready') seen.push(e);
  });
  return { seen, off };
}

/** Asserts exactly one event was captured and returns its payload, without indexing blind. */
function onlyOutcome(seen: PipelineEvent[]): BugHuntEventData {
  expect(seen).toHaveLength(1);
  const first = seen[0];
  if (!first) throw new Error('expected exactly one bug_hunt_ready event');
  return first.data as BugHuntEventData;
}

/** A QueryFn that fails the way a real SDK/subprocess failure does: it throws. */
const makeFailingQueryFn = (error: Error): QueryFn =>
  // eslint-disable-next-line require-yield
  async function* failingBugHunt() {
    throw error;
  };

const EVENT_PROJECT_ID = 'test-bug-hunt-events-app';
const EMPTY_PROJECT_ID = 'test-bug-hunt-empty-app';

describe('Bug Hunt completion signal: the bug_hunt_ready event contract', () => {
  let capture: { seen: PipelineEvent[]; off: () => void } | undefined;

  function watch(projectId: string): PipelineEvent[] {
    capture = captureBugHuntEvents(projectId);
    return capture.seen;
  }

  beforeAll(async () => {
    for (const id of [EVENT_PROJECT_ID, EMPTY_PROJECT_ID]) {
      await fs.rm(paths.projectDir(id), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
    const events = await createProject({
      name: 'Test Bug Hunt Events App',
      description: 'bug_hunt_ready contract fixture.',
    });
    // Deliberately left with zero commits: the no-commits skip path needs a
    // repo that git init created and nothing ever committed into.
    const empty = await createProject({ name: 'Test Bug Hunt Empty App', description: 'Empty-repo fixture.' });
    // Pin the slugified ids: every paths.* lookup below is built from these
    // constants, and a mismatch would silently point the assertions at a
    // directory that does not exist (which the no-commits path would pass).
    expect(events.id).toBe(EVENT_PROJECT_ID);
    expect(empty.id).toBe(EMPTY_PROJECT_ID);
  });

  afterAll(async () => {
    for (const id of [EVENT_PROJECT_ID, EMPTY_PROJECT_ID]) {
      await fs.rm(paths.projectDir(id), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  afterEach(() => {
    // Unsubscribe unconditionally — a leaked listener is cross-file noise.
    capture?.off();
    capture = undefined;
  });

  it('publishes exactly one ok:true event carrying the recorded bug count and the scanned headSha', async () => {
    const codeDir = paths.codeDir(EVENT_PROJECT_ID);
    await fs.writeFile(`${codeDir}/app.txt`, 'v1\n', 'utf8');
    const git = simpleGit(codeDir);
    await git.add('app.txt');
    await git.commit('feat: initial app');
    const headSha = (await git.revparse(['HEAD'])).trim();

    const seen = watch(EVENT_PROJECT_ID);
    const generator = new BugHuntGeneratorImpl(
      new ClaudeClient(
        makeBugHuntQueryFn([
          { title: 'Off-by-one in the pager', description: 'The last page is skipped.', trigger: 'Paginate past page 1.' },
          { title: 'Unclosed file handle', description: 'The reader is never closed.', trigger: 'Read a file twice.' },
        ]),
      ),
    );

    await generator.run(EVENT_PROJECT_ID);

    const outcome = onlyOutcome(seen);
    expect(outcome.ok).toBe(true);
    expect(outcome.count).toBe(2);
    expect(outcome.headSha).toBe(headSha);
    expect(outcome.skipped).toBeUndefined();
    expect(outcome.error).toBeUndefined();
    // The count is the number actually recorded, not the number submitted.
    expect(await listIdeationEntries(EVENT_PROJECT_ID)).toHaveLength(2);
  });

  it('publishes exactly one { ok: true, count: 0, skipped: "no-commits" } event for an empty repo, and writes no last-run record', async () => {
    const seen = watch(EMPTY_PROJECT_ID);
    const generator = new BugHuntGeneratorImpl(new ClaudeClient(makeBugHuntQueryFn([])));

    await generator.run(EMPTY_PROJECT_ID);

    const outcome = onlyOutcome(seen);
    expect(outcome.ok).toBe(true);
    expect(outcome.count).toBe(0);
    expect(outcome.skipped).toBe('no-commits');
    expect(outcome.error).toBeUndefined();

    // Nothing was scanned, so neither last-run file may exist.
    await expect(fs.access(paths.lastBugHuntPath(EMPTY_PROJECT_ID))).rejects.toThrow();
    await expect(fs.access(paths.lastBugHuntErrorPath(EMPTY_PROJECT_ID))).rejects.toThrow();
  });

  it('publishes exactly one ok:false event AND still rejects, so the route warn log and triggerBugHunt .catch keep firing', async () => {
    const boom = new Error('the model subprocess died unexpectedly');
    const seen = watch(EVENT_PROJECT_ID);
    const generator = new BugHuntGeneratorImpl(new ClaudeClient(makeFailingQueryFn(boom)));

    // Decision 4: publishing the failure must NOT swallow it. Two existing log
    // sites (the route's `void runPromise.catch(...)` and triggerBugHunt's own
    // .catch) are the only places a failed background hunt is recorded, and
    // both depend on this promise rejecting with the original error.
    await expect(generator.run(EVENT_PROJECT_ID)).rejects.toThrow('the model subprocess died unexpectedly');

    const outcome = onlyOutcome(seen);
    expect(outcome.ok).toBe(false);
    expect(outcome.count).toBe(0);
    expect(outcome.error).toBe('the model subprocess died unexpectedly');
    expect(outcome.skipped).toBeUndefined();
  });

  it('passes a short failure message through verbatim', async () => {
    const seen = watch(EVENT_PROJECT_ID);
    const generator = new BugHuntGeneratorImpl(new ClaudeClient(makeFailingQueryFn(new Error('rate limited'))));

    await expect(generator.run(EVENT_PROJECT_ID)).rejects.toThrow('rate limited');

    const outcome = onlyOutcome(seen);
    expect(outcome.error).toBe('rate limited');
    expect(outcome.error).not.toContain('…');
  });

  it('truncates a failure message longer than 500 chars to 500 chars + a single-character ellipsis', async () => {
    // 600 chars: well past the MAX_EVENT_ERROR_CHARS = 500 cap. Asserted as a
    // length bound + elision marker rather than as exact text, so the cap can
    // move without rewriting the expectation's payload.
    const longMessage = `START${'x'.repeat(585)}TAILMARKER`;
    expect(longMessage).toHaveLength(600);

    const seen = watch(EVENT_PROJECT_ID);
    const generator = new BugHuntGeneratorImpl(new ClaudeClient(makeFailingQueryFn(new Error(longMessage))));

    await expect(generator.run(EVENT_PROJECT_ID)).rejects.toThrow(longMessage);

    const outcome = onlyOutcome(seen);
    const error = outcome.error ?? '';
    expect(error.length).toBeLessThanOrEqual(501);
    expect(error).toHaveLength(501);
    expect(error.endsWith('…')).toBe(true);
    // A single U+2026, not three ASCII dots.
    expect(error.slice(-3)).not.toBe('...');
    expect(error.slice(0, 500)).toBe(longMessage.slice(0, 500));
    // The un-truncated original never reaches a browser.
    expect(error).not.toContain('TAILMARKER');
    expect(error).not.toBe(longMessage);
  });

  it('records the failure in last-bug-hunt-error.json and leaves an existing last-bug-hunt.json success record untouched', async () => {
    // The whole point of the two-file split: a failed hunt must not erase the
    // last successful hunt's bugsFound.
    await fs.mkdir(paths.watcherDir(EVENT_PROJECT_ID), { recursive: true });
    const successRecord = JSON.stringify(
      { ok: true, at: '2026-09-01T00:00:00.000Z', headSha: 'cafebabe', bugsFound: 7 },
      null,
      2,
    );
    await fs.writeFile(paths.lastBugHuntPath(EVENT_PROJECT_ID), successRecord, 'utf8');

    const longMessage = 'E'.repeat(700);
    const seen = watch(EVENT_PROJECT_ID);
    const generator = new BugHuntGeneratorImpl(new ClaudeClient(makeFailingQueryFn(new Error(longMessage))));

    await expect(generator.run(EVENT_PROJECT_ID)).rejects.toThrow();

    const errorRecord = JSON.parse(
      await fs.readFile(paths.lastBugHuntErrorPath(EVENT_PROJECT_ID), 'utf8'),
    ) as { ok: boolean; at: string; error: string };
    expect(errorRecord.ok).toBe(false);
    expect(typeof errorRecord.at).toBe('string');
    expect(errorRecord.error).toHaveLength(501);
    // The durable record carries the same capped string the event did.
    expect(errorRecord.error).toBe(onlyOutcome(seen).error);

    // Byte-for-byte: the success record is a different file and was not rewritten.
    expect(await fs.readFile(paths.lastBugHuntPath(EVENT_PROJECT_ID), 'utf8')).toBe(successRecord);
  });

  it('publishes nothing for a run the in-flight guard refuses, and throws synchronously', async () => {
    let releaseFirst!: () => void;
    const blocker = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const blockingQueryFn: QueryFn = async function* blockingFn({ options }) {
      yield systemInit('guard', options?.cwd ?? '');
      await blocker;
      const submission = bugReportsSubmissionSchema.parse({ bugs: [] });
      await callSubmissionTool(options, SUBMIT_BUG_REPORTS_TOOL, submission);
      yield resultSuccess('guard');
    };
    const generator = new BugHuntGeneratorImpl(new ClaudeClient(blockingQueryFn));

    const seen = watch(EVENT_PROJECT_ID);
    const firstRun = generator.run(EVENT_PROJECT_ID);

    // Synchronously, not as a rejected promise — the route calls run() without
    // awaiting it and must be able to answer 409 rather than 202.
    expect(() => generator.run(EVENT_PROJECT_ID)).toThrow(BugHuntAlreadyRunningError);
    expect(seen).toHaveLength(0);

    releaseFirst();
    await firstRun;

    // The first run's own single event, and nothing from the refused one.
    expect(onlyOutcome(seen).ok).toBe(true);

    // The slot is free again once the run has finished.
    await expect(generator.run(EVENT_PROJECT_ID)).resolves.toBeUndefined();
  });

  it('records the sha the run died on, in both the failure record and the failure event', async () => {
    // The sha is captured before the SDK call precisely so a failure can name
    // the commit it died on — provenance is most useful when the run failed.
    const headSha = (await simpleGit(paths.codeDir(EVENT_PROJECT_ID)).revparse(['HEAD'])).trim();

    const seen = watch(EVENT_PROJECT_ID);
    const generator = new BugHuntGeneratorImpl(
      new ClaudeClient(makeFailingQueryFn(new Error('the model subprocess died unexpectedly'))),
    );

    await expect(generator.run(EVENT_PROJECT_ID)).rejects.toThrow();

    const outcome = onlyOutcome(seen);
    expect(outcome.ok).toBe(false);
    expect(outcome.headSha).toBe(headSha);

    const record = JSON.parse(
      await fs.readFile(paths.lastBugHuntErrorPath(EVENT_PROJECT_ID), 'utf8'),
    ) as { ok: boolean; headSha?: string };
    expect(record.ok).toBe(false);
    expect(record.headSha).toBe(headSha);
  });

  it('a subscriber that throws on the success event cannot turn a successful run into a failure', async () => {
    // publishOutcome runs inside run()'s `.then()`, upstream of its `.catch`,
    // so before eventBus.publish isolated subscriber throws a single throwing
    // listener (the SSE route's `send` writes to a socket and JSON.stringifies
    // an arbitrary payload — both can throw) would have written a durable
    // failure record and published a second `ok: false` event for a run that
    // in fact succeeded.
    await fs.rm(paths.lastBugHuntErrorPath(EVENT_PROJECT_ID), { force: true });

    const seen = watch(EVENT_PROJECT_ID);
    const offThrower = eventBus.subscribe(EVENT_PROJECT_ID, (e) => {
      if (e.type === 'bug_hunt_ready') throw new Error('a subscriber exploded');
    });
    const generator = new BugHuntGeneratorImpl(new ClaudeClient(makeBugHuntQueryFn([])));

    try {
      await expect(generator.run(EVENT_PROJECT_ID)).resolves.toBeUndefined();
      expect(onlyOutcome(seen).ok).toBe(true);
      await expect(fs.access(paths.lastBugHuntErrorPath(EVENT_PROJECT_ID))).rejects.toThrow();
    } finally {
      offThrower();
    }
  });

  it('releases the in-flight slot BEFORE publishing, so a listener that re-triggers a hunt does not hit a spurious 409', async () => {
    const generator = new BugHuntGeneratorImpl(new ClaudeClient(makeBugHuntQueryFn([])));
    let reentered = false;
    let reentrantThrew: unknown;
    let reentrantRun: Promise<void> | undefined;

    const off = eventBus.subscribe(EVENT_PROJECT_ID, (e) => {
      if (e.type !== 'bug_hunt_ready' || reentered) return;
      reentered = true;
      try {
        reentrantRun = generator.run(EVENT_PROJECT_ID);
      } catch (err) {
        reentrantThrew = err;
      }
    });

    try {
      await generator.run(EVENT_PROJECT_ID);
      expect(reentered).toBe(true);
      expect(reentrantThrew).toBeUndefined();
      await reentrantRun;
    } finally {
      off();
    }
  });
});

// ---------------------------------------------------------------------------
// The failure record must never resurrect a deleted project.
//
// `recordBugHuntFailure` is the one write in the Bug Hunt path that can CREATE
// a project directory (`mkdir -p` on `watcher/`), and it runs on the failure
// path — which is exactly where an in-flight hunt lands when `DELETE /:id`
// removes the tree out from under it (the documented fire-and-forget deletion
// race: nothing can cancel a running scan). Without the project-exists guard
// the failed run would recreate `data/projects/<id>/`, leaving a phantom that
// `listProjects` logs as an unreadable project directory forever.
// ---------------------------------------------------------------------------
describe('Bug Hunt failure record vs. a project deleted mid-run', () => {
  const DELETED_PROJECT_ID = 'test-bug-hunt-deleted-app';

  afterAll(async () => {
    await fs.rm(paths.projectDir(DELETED_PROJECT_ID), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  });

  it('writes nothing and leaves no phantom directory when the project vanishes mid-run', async () => {
    await fs.rm(paths.projectDir(DELETED_PROJECT_ID), {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
    const created = await createProject({
      name: 'Test Bug Hunt Deleted App',
      description: 'Deletion-race fixture.',
    });
    expect(created.id).toBe(DELETED_PROJECT_ID);

    const codeDir = paths.codeDir(DELETED_PROJECT_ID);
    await fs.writeFile(`${codeDir}/app.txt`, 'v1\n', 'utf8');
    const git = simpleGit(codeDir);
    await git.add('app.txt');
    await git.commit('feat: initial app');

    const seen: PipelineEvent[] = [];
    const off = eventBus.subscribe(DELETED_PROJECT_ID, (e) => {
      if (e.type === 'bug_hunt_ready') seen.push(e);
    });

    // The run gets past hasCommits/currentSha (so it has a sha and will take
    // the real failure path), then the project is deleted underneath it and
    // the SDK call fails the way a vanished cwd makes it fail.
    const deletingQueryFn: QueryFn =
      // eslint-disable-next-line require-yield
      async function* deletingFn() {
        await fs.rm(paths.projectDir(DELETED_PROJECT_ID), {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 100,
        });
        throw new Error('ENOENT: no such file or directory, uv_cwd');
      };

    try {
      await expect(
        new BugHuntGeneratorImpl(new ClaudeClient(deletingQueryFn)).run(DELETED_PROJECT_ID),
      ).rejects.toThrow('uv_cwd');

      // The event still fires — an in-memory publish costs nothing and any
      // still-open tab deserves to hear that the run ended.
      expect(seen).toHaveLength(1);
      expect((seen[0]?.data as { ok: boolean }).ok).toBe(false);

      // …but nothing was written back, so the deleted project stays deleted.
      await expect(fs.access(paths.projectDir(DELETED_PROJECT_ID))).rejects.toThrow();
    } finally {
      off();
    }
  });
});
