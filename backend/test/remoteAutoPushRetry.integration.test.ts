import fs from 'node:fs/promises';
import path from 'node:path';
import simpleGit from 'simple-git';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

/**
 * Mocks ONLY `pushToRemote` on `git/remoteClient.ts`, keeping every other
 * export (classifyGitError, isRetryablePushError, scrubSecrets, ...) real —
 * per loop-0007's test-plan. This lets us control the exact failure sequence
 * a push attempt sees without needing a real flaky remote.
 */
vi.mock('../src/git/remoteClient.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/git/remoteClient.js')>();
  return { ...actual, pushToRemote: vi.fn() };
});

import { buildServer } from '../src/api/server.js';
import { renderSubagentFile } from '../src/claude/subagentFiles.js';
import { config } from '../src/config.js';
import { eventBus, type PipelineEvent } from '../src/events/bus.js';
import { pushToRemote, RemoteError } from '../src/git/remoteClient.js';
import { loadState } from '../src/orchestrator/orchestrator.js';
import * as paths from '../src/projects/paths.js';
import { getProject } from '../src/projects/projectStore.js';
import { agentTeamManifestSchema } from '../src/projects/schemas.js';

const pushToRemoteMock = pushToRemote as unknown as Mock;

/**
 * Follows remoteAutoPush.integration.test.ts's fixture/isolation pattern
 * exactly (own project ids under test/.tmp-data, driven end to end via
 * POST /stage/complete-stub with no real stage handlers registered) — see
 * that file for the rationale of each helper below. The one difference:
 * `pushToRemote` is mocked module-wide in THIS file (see vi.mock above), so
 * `attachRemote` passes `verify: false` to skip the one remaining real
 * network call (`verifyRemote`/`ls-remote`) that PUT /:id/remote makes by
 * default, and the "remote" URL never needs to resolve to anything real.
 */
const PROJECT_RETRY_SUCCESS = 'test-remote-autopush-retry-success';
const PROJECT_RETRY_EXHAUSTED = 'test-remote-autopush-retry-exhausted';
const PROJECT_RETRY_FATAL = 'test-remote-autopush-retry-fatal';
const ALL_PROJECT_IDS = [PROJECT_RETRY_SUCCESS, PROJECT_RETRY_EXHAUSTED, PROJECT_RETRY_FATAL];

const FAKE_REMOTE_URL = path.resolve(process.cwd(), 'test', '.tmp-data', 'remoteAutoPushRetry-fake-remote');

async function createProjectViaApi(app: FastifyInstance, id: string, name: string): Promise<void> {
  const res = await app.inject({ method: 'POST', url: '/api/projects', payload: { name, description: 'fixture' } });
  expect(res.statusCode).toBe(201);
  expect(res.json().id).toBe(id);
}

async function attachRemote(app: FastifyInstance, projectId: string): Promise<void> {
  const res = await app.inject({
    method: 'PUT',
    url: `/api/projects/${projectId}/remote`,
    // verify: false — the one real network call PUT /:id/remote otherwise
    // makes (verifyRemote/ls-remote) is NOT mocked in this file, and
    // FAKE_REMOTE_URL doesn't need to resolve to a real repo since every
    // actual push in these tests goes through the mocked pushToRemote.
    payload: { url: FAKE_REMOTE_URL, autoPush: true, verify: false },
  });
  expect(res.statusCode).toBe(200);
}

async function commitFileInCode(projectId: string, fileName: string, content: string, message: string): Promise<string> {
  const codeDir = paths.codeDir(projectId);
  await fs.writeFile(path.join(codeDir, fileName), content, 'utf8');
  const git = simpleGit(codeDir);
  await git.add(fileName);
  await git.commit(message);
  return (await git.revparse(['HEAD'])).trim();
}

/** Promotion reads real staged files off disk, so a stubbed AGENT_DESIGN must leave some. */
async function stageAgentTeamFiles(projectId: string): Promise<void> {
  const loopId = (await loadState(projectId))!.currentLoopId;
  const dir = paths.agentTeamDir(projectId, loopId);
  await fs.mkdir(dir, { recursive: true });
  const agent = {
    name: 'stub-agent',
    description: 'A stub agent for auto-push retry tests.',
    systemPrompt: 'You are a stub.',
    tools: ['Read'],
    rationale: 'Needed so promotion has something to promote.',
  };
  await fs.writeFile(paths.agentTeamMdPath(projectId, loopId, agent.name), renderSubagentFile(agent), 'utf8');
  await fs.writeFile(
    paths.agentTeamManifestPath(projectId, loopId),
    JSON.stringify(
      agentTeamManifestSchema.parse({
        orchestrationNotes: '',
        agents: [{ ...agent, systemPrompt: undefined }].map(({ systemPrompt: _sp, ...rest }) => rest),
      }),
      null,
      2,
    ),
    'utf8',
  );
}

async function runStage(app: FastifyInstance, projectId: string, summary: string): Promise<void> {
  const start = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/stage/start` });
  expect(start.statusCode).toBe(200);
  const done = await app.inject({
    method: 'POST',
    url: `/api/projects/${projectId}/stage/complete-stub`,
    payload: { summary },
  });
  expect(done.statusCode).toBe(200);
}

async function approve(app: FastifyInstance, projectId: string): Promise<void> {
  const res = await app.inject({
    method: 'POST',
    url: `/api/projects/${projectId}/stage/review`,
    payload: { status: 'approved' },
  });
  expect(res.statusCode).toBe(200);
}

async function startLoop(app: FastifyInstance, projectId: string, title: string): Promise<void> {
  const res = await app.inject({
    method: 'POST',
    url: `/api/projects/${projectId}/loops`,
    payload: { title, ideaMarkdown: `Build ${title}.` },
  });
  expect(res.statusCode).toBe(201);
}

/**
 * Drives Planning through Implementation-approved (landing on BUGFIX/pending),
 * commits a file into code/ so there is something to push, then stub-completes
 * BUGFIX, which closes the loop and fires the fire-and-forget auto-push whose
 * retry loop is under test. Returns the raw complete-stub HTTP response so
 * callers can assert the pipeline itself never stalled or errored, regardless
 * of how the mocked push behaves.
 */
async function driveLoopToClose(app: FastifyInstance, projectId: string, title: string) {
  await startLoop(app, projectId, title);

  await runStage(app, projectId, 'stub plan');
  await approve(app, projectId);

  await runStage(app, projectId, 'stub agent team');
  await stageAgentTeamFiles(projectId);
  await approve(app, projectId);

  await runStage(app, projectId, 'stub implementation');
  await approve(app, projectId); // -> BUGFIX/pending

  const start = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/stage/start` });
  expect(start.statusCode).toBe(200);

  await commitFileInCode(projectId, 'work.txt', `work for ${title}\n`, 'feat: work committed in bugfix');

  return app.inject({
    method: 'POST',
    url: `/api/projects/${projectId}/stage/complete-stub`,
    payload: { summary: 'stub bugfix' },
  });
}

interface RemotePushEventData {
  ok: boolean;
  attempts?: number;
  retrying?: boolean;
  kind?: string;
  error?: string;
}

/**
 * Subscribes directly to the in-process eventBus for `projectId` BEFORE the
 * loop is driven to close, so every `remote_push` event triggerRemotePush's
 * retry loop publishes is captured live — including interim `retrying: true`
 * events, which the task brief specifically warns are easy to miss if you
 * instead poll project.json on disk (the tiny configured backoff delays make
 * the whole retry sequence finish in single-digit milliseconds). Resolves
 * `done` on the first event that is NOT an interim retry (i.e. either a
 * success, or a failure with `retrying` falsy — success or exhausted/fatal).
 */
function collectRemotePushEvents(projectId: string): {
  events: PipelineEvent[];
  done: Promise<void>;
  unsubscribe: () => void;
} {
  const events: PipelineEvent[] = [];
  let resolveDone!: () => void;
  let rejectDone!: (err: Error) => void;
  const done = new Promise<void>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  const timer = setTimeout(() => {
    rejectDone(new Error(`timed out waiting for a final (non-retrying) remote_push event on ${projectId}`));
  }, 8000);

  const unsubscribe = eventBus.subscribe(projectId, (event) => {
    if (event.type !== 'remote_push') return;
    events.push(event);
    const data = event.data as RemotePushEventData;
    if (!data.retrying) {
      clearTimeout(timer);
      resolveDone();
    }
  });

  return { events, done, unsubscribe };
}

describe('Auto-push retry/backoff on loop close: orchestrator/remoteSync.ts', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    for (const id of ALL_PROJECT_IDS) {
      await fs.rm(paths.projectDir(id), { recursive: true, force: true });
    }
    app = await buildServer();
    await app.ready();

    await createProjectViaApi(app, PROJECT_RETRY_SUCCESS, 'Test Remote Autopush Retry Success');
    await createProjectViaApi(app, PROJECT_RETRY_EXHAUSTED, 'Test Remote Autopush Retry Exhausted');
    await createProjectViaApi(app, PROJECT_RETRY_FATAL, 'Test Remote Autopush Retry Fatal');

    await attachRemote(app, PROJECT_RETRY_SUCCESS);
    await attachRemote(app, PROJECT_RETRY_EXHAUSTED);
    await attachRemote(app, PROJECT_RETRY_FATAL);
  });

  afterAll(async () => {
    await app.close();
    for (const id of ALL_PROJECT_IDS) {
      await fs.rm(paths.projectDir(id), { recursive: true, force: true });
    }
  });

  beforeEach(() => {
    pushToRemoteMock.mockReset();
  });

  it('retries a transient (timeout) failure and succeeds on a later attempt: interim retrying:true events fire, final record has ok:true and attempts === total call count', async () => {
    let calls = 0;
    // Two retryable failures, then success — three attempts total, well under
    // this file's default maxRetries+1 ceiling (see config.remotePushRetryMaxRetries).
    pushToRemoteMock.mockImplementation(async () => {
      calls += 1;
      if (calls < 3) {
        throw new RemoteError('simulated: block timeout reached', 'timeout');
      }
      return { pushed: true, sha: 'a'.repeat(40), branch: 'main', alreadyUpToDate: false };
    });

    const { events, done, unsubscribe } = collectRemotePushEvents(PROJECT_RETRY_SUCCESS);
    try {
      const res = await driveLoopToClose(app, PROJECT_RETRY_SUCCESS, 'Retry then succeed');
      expect(res.statusCode).toBe(200);
      expect(res.json().currentStage).toBe('IDEATION');
      expect(res.json().currentStatus).toBe('pending');

      await done;
    } finally {
      unsubscribe();
    }

    expect(calls).toBe(3);
    expect(events).toHaveLength(3);

    const data = events.map((e) => e.data as RemotePushEventData);
    const first = data[0]!;
    const second = data[1]!;
    const final = data[2]!;
    expect(first).toMatchObject({ ok: false, retrying: true, attempts: 1, kind: 'timeout' });
    expect(second).toMatchObject({ ok: false, retrying: true, attempts: 2, kind: 'timeout' });
    expect(final.ok).toBe(true);
    expect(final.attempts).toBe(3);
    expect(final.retrying).toBeFalsy();

    // project.json is written (recordRemotePush) before the event publishes,
    // so this must already reflect the same final outcome.
    const project = await getProject(PROJECT_RETRY_SUCCESS);
    expect(project.remote?.lastPush?.ok).toBe(true);
    expect(project.remote?.lastPush?.attempts).toBe(3);
    expect(project.remote?.lastPush?.retrying).toBeFalsy();
  });

  it('exhausts retries when every attempt is retryable-fail: attempts === maxRetries+1, final record ok:false', async () => {
    pushToRemoteMock.mockImplementation(async () => {
      throw new RemoteError('simulated: 503 service unavailable', 'server-error');
    });

    const maxAttempts = config.remotePushRetryMaxRetries + 1;

    const { events, done, unsubscribe } = collectRemotePushEvents(PROJECT_RETRY_EXHAUSTED);
    try {
      const res = await driveLoopToClose(app, PROJECT_RETRY_EXHAUSTED, 'Retries exhausted');
      expect(res.statusCode).toBe(200);
      expect(res.json().currentStage).toBe('IDEATION');
      expect(res.json().currentStatus).toBe('pending');

      await done;
    } finally {
      unsubscribe();
    }

    expect(pushToRemoteMock).toHaveBeenCalledTimes(maxAttempts);
    expect(events).toHaveLength(maxAttempts);

    const interim = events.slice(0, -1).map((e) => e.data as RemotePushEventData);
    for (const [i, data] of interim.entries()) {
      expect(data).toMatchObject({ ok: false, retrying: true, attempts: i + 1, kind: 'server-error' });
    }

    const final = events[events.length - 1]!.data as RemotePushEventData;
    expect(final.ok).toBe(false);
    expect(final.attempts).toBe(maxAttempts);
    expect(final.retrying).toBeFalsy();
    expect(final.kind).toBe('server-error');

    const project = await getProject(PROJECT_RETRY_EXHAUSTED);
    expect(project.remote?.lastPush?.ok).toBe(false);
    expect(project.remote?.lastPush?.attempts).toBe(maxAttempts);
    expect(project.remote?.lastPush?.retrying).toBeFalsy();
    expect(project.remote?.lastPush?.kind).toBe('server-error');
  });

  it('a fatal (auth) failure makes exactly one attempt: no retry, attempts absent-or-1, ok:false', async () => {
    pushToRemoteMock.mockImplementation(async () => {
      throw new RemoteError('simulated: authentication failed', 'auth');
    });

    const { events, done, unsubscribe } = collectRemotePushEvents(PROJECT_RETRY_FATAL);
    try {
      const res = await driveLoopToClose(app, PROJECT_RETRY_FATAL, 'Fatal single attempt');
      expect(res.statusCode).toBe(200);
      expect(res.json().currentStage).toBe('IDEATION');
      expect(res.json().currentStatus).toBe('pending');

      await done;
    } finally {
      unsubscribe();
    }

    expect(pushToRemoteMock).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(1);

    const final = events[0]!.data as RemotePushEventData;
    expect(final.ok).toBe(false);
    expect(final.retrying).toBeFalsy();
    expect(final.kind).toBe('auth');
    expect([undefined, 1]).toContain(final.attempts);

    const project = await getProject(PROJECT_RETRY_FATAL);
    expect(project.remote?.lastPush?.ok).toBe(false);
    expect(project.remote?.lastPush?.retrying).toBeFalsy();
    expect(project.remote?.lastPush?.kind).toBe('auth');
    expect([undefined, 1]).toContain(project.remote?.lastPush?.attempts);
  });
});
