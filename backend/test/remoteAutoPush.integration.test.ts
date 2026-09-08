import fs from 'node:fs/promises';
import path from 'node:path';
import simpleGit from 'simple-git';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server.js';
import { renderSubagentFile } from '../src/claude/subagentFiles.js';
import { loadState } from '../src/orchestrator/orchestrator.js';
import * as paths from '../src/projects/paths.js';
import { getProject } from '../src/projects/projectStore.js';
import { agentTeamManifestSchema, type GitRemoteConfig } from '../src/projects/schemas.js';

/**
 * Recursive removal options for this file's setup/teardown.
 *
 * These scenarios deliberately drive fire-and-forget background work (auto-push
 * and its retries, mirror sync, the suggestion scan) that keeps writing under
 * the directories being removed and that no test awaits to completion. A file
 * created between rmdir's readdir and its unlink surfaces as ENOTEMPTY and
 * fails the *suite* while every assertion in it passes — a flake documented
 * across several loops. Node retries exactly that error class with a linear
 * backoff, which is all this needs.
 */
const RM_RESILIENT = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 } as const;


/**
 * Drives whole loops via POST /stage/complete-stub (no stage handlers
 * registered in this module — see loopLifecycle.integration.test.ts, whose
 * stub-driving pattern this file follows) and exercises the fire-and-forget
 * auto-push hook (`orchestrator/remoteSync.ts`'s `triggerRemotePush`) that
 * fires on the BUGFIX -> IDEATION transition. Fully offline: every "remote"
 * here is a local bare repo under this file's own temp dir. Each of the
 * three cases below uses its own project id and its own bare repo so the
 * cases can't interfere with each other even though vitest may run other
 * test files in parallel.
 */
const PROJECT_SUCCESS = 'test-remote-autopush-success';
const PROJECT_OFF = 'test-remote-autopush-off';
const PROJECT_FAIL = 'test-remote-autopush-fail';
const ALL_PROJECT_IDS = [PROJECT_SUCCESS, PROJECT_OFF, PROJECT_FAIL];

const BARES_ROOT = path.resolve(process.cwd(), 'test', '.tmp-data', 'remoteAutoPush-bares');
const BARE_SUCCESS = path.join(BARES_ROOT, 'bare-success');
const BARE_OFF = path.join(BARES_ROOT, 'bare-off');
const BARE_FAIL = path.join(BARES_ROOT, 'bare-fail');

async function createProjectViaApi(app: FastifyInstance, id: string, name: string): Promise<void> {
  const res = await app.inject({ method: 'POST', url: '/api/projects', payload: { name, description: 'fixture' } });
  expect(res.statusCode).toBe(201);
  expect(res.json().id).toBe(id);
}

async function attachRemote(
  app: FastifyInstance,
  projectId: string,
  bareUrl: string,
  autoPush: boolean,
): Promise<void> {
  const res = await app.inject({
    method: 'PUT',
    url: `/api/projects/${projectId}/remote`,
    payload: { url: bareUrl, autoPush },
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

/** `git --git-dir=<bare> rev-parse <branch>`, matching a bare repo's own on-disk ref. */
async function bareRevParse(bare: string, branch: string): Promise<string> {
  const out = await simpleGit().raw(['--git-dir', bare, 'rev-parse', branch]);
  return out.trim();
}

/** Promotion reads real staged files off disk, so a stubbed AGENT_DESIGN must leave some. */
async function stageAgentTeamFiles(projectId: string): Promise<void> {
  const loopId = (await loadState(projectId))!.currentLoopId;
  const dir = paths.agentTeamDir(projectId, loopId);
  await fs.mkdir(dir, { recursive: true });
  const agent = {
    name: 'stub-agent',
    description: 'A stub agent for auto-push tests.',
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
 * starts BUGFIX, runs `beforeBugfixCompletes` (the hook under test — e.g.
 * committing a file into code/, or deleting the bare repo out from under the
 * push), then stub-completes BUGFIX, which closes the loop and fires the
 * fire-and-forget auto-push. Returns the raw complete-stub HTTP response so
 * callers can assert the pipeline itself never stalled or errored.
 */
async function driveLoopToClose(
  app: FastifyInstance,
  projectId: string,
  title: string,
  beforeBugfixCompletes: () => Promise<void>,
) {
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

  await beforeBugfixCompletes();

  return app.inject({
    method: 'POST',
    url: `/api/projects/${projectId}/stage/complete-stub`,
    payload: { summary: 'stub bugfix' },
  });
}

/**
 * Auto-push fires from `completeStage` fire-and-forget (see remoteSync.ts's
 * docstring) — it has not necessarily landed by the time complete-stub's HTTP
 * response returns. Poll project.json for the effect instead of a fixed sleep.
 */
async function waitForLastPush(
  projectId: string,
  timeoutMs = 5000,
): Promise<NonNullable<GitRemoteConfig['lastPush']>> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const project = await getProject(projectId);
    if (project.remote?.lastPush) return project.remote.lastPush;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for remote.lastPush on ${projectId}`);
}

describe('Auto-push on loop close: orchestrator/remoteSync.ts', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    for (const id of ALL_PROJECT_IDS) {
      await fs.rm(paths.projectDir(id), RM_RESILIENT);
    }
    await fs.rm(BARES_ROOT, RM_RESILIENT);
    await fs.mkdir(BARES_ROOT, { recursive: true });
    for (const bare of [BARE_SUCCESS, BARE_OFF, BARE_FAIL]) {
      await fs.mkdir(bare, { recursive: true });
      await simpleGit(bare).init(true);
    }

    app = await buildServer();
    await app.ready();

    await createProjectViaApi(app, PROJECT_SUCCESS, 'Test Remote Autopush Success');
    await createProjectViaApi(app, PROJECT_OFF, 'Test Remote Autopush Off');
    await createProjectViaApi(app, PROJECT_FAIL, 'Test Remote Autopush Fail');
  });

  afterAll(async () => {
    await app.close();
    for (const id of ALL_PROJECT_IDS) {
      await fs.rm(paths.projectDir(id), RM_RESILIENT);
    }
    await fs.rm(BARES_ROOT, RM_RESILIENT);
  });

  it('autoPush: true pushes code/ HEAD to the bare repo once the loop closes', async () => {
    await attachRemote(app, PROJECT_SUCCESS, BARE_SUCCESS, true);

    let sha = '';
    const res = await driveLoopToClose(app, PROJECT_SUCCESS, 'Autopush success idea', async () => {
      sha = await commitFileInCode(PROJECT_SUCCESS, 'work.txt', 'bugfix-stage work\n', 'feat: work committed in bugfix');
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().currentStage).toBe('IDEATION');
    expect(res.json().currentStatus).toBe('pending');

    const lastPush = await waitForLastPush(PROJECT_SUCCESS);
    expect(lastPush.ok).toBe(true);
    expect(lastPush.trigger).toBe('loop_completed');
    expect(lastPush.sha).toBe(sha);

    const codeSha = (await simpleGit(paths.codeDir(PROJECT_SUCCESS)).revparse(['HEAD'])).trim();
    expect(codeSha).toBe(sha);
    expect(await bareRevParse(BARE_SUCCESS, 'main')).toBe(sha);
  });

  it('autoPush: false pushes nothing and records no lastPush', async () => {
    await attachRemote(app, PROJECT_OFF, BARE_OFF, false);

    const res = await driveLoopToClose(app, PROJECT_OFF, 'Autopush off idea', async () => {
      await commitFileInCode(PROJECT_OFF, 'work.txt', 'should not be pushed\n', 'feat: work committed (no push)');
    });

    // Positive signal first: the loop actually closed and parked on IDEATION.
    expect(res.statusCode).toBe(200);
    expect(res.json().currentStage).toBe('IDEATION');
    expect(res.json().currentStatus).toBe('pending');

    // Only now assert the negative — bounded wait so a wrongly-fired async
    // push has every chance to show up before we check it didn't.
    await new Promise((r) => setTimeout(r, 400));
    const project = await getProject(PROJECT_OFF);
    expect(project.remote?.lastPush).toBeUndefined();

    await expect(
      simpleGit().raw(['--git-dir', BARE_OFF, 'rev-parse', 'main']),
    ).rejects.toThrow();
  });

  it('a mid-flight push failure (bare repo deleted) still parks the pipeline on IDEATION/pending and records lastPush.ok === false', async () => {
    await attachRemote(app, PROJECT_FAIL, BARE_FAIL, true);

    const res = await driveLoopToClose(app, PROJECT_FAIL, 'Autopush fail idea', async () => {
      await commitFileInCode(PROJECT_FAIL, 'work.txt', 'work that will fail to push\n', 'feat: work committed before failure');
      // Delete the "remote" out from under the push, mid-test.
      await fs.rm(BARE_FAIL, RM_RESILIENT);
    });

    // The fire-and-forget hook must never throw into, or stall, completeStage.
    expect(res.statusCode).toBe(200);
    expect(res.json().currentStage).toBe('IDEATION');
    expect(res.json().currentStatus).toBe('pending');

    const state = await loadState(PROJECT_FAIL);
    expect(state?.currentStage).toBe('IDEATION');
    expect(state?.currentStatus).toBe('pending');

    const lastPush = await waitForLastPush(PROJECT_FAIL);
    expect(lastPush.ok).toBe(false);
    expect(typeof lastPush.error).toBe('string');
    expect(lastPush.error!.length).toBeGreaterThan(0);
    // Nothing secret was ever in play for this local-path remote, but the
    // recorded error must still be a plain scrubbed string, not a raw object.
    expect(lastPush.error).not.toMatch(/:\/\/[^\s]*@/);
  });
});
