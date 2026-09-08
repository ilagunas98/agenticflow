import fs from 'node:fs/promises';
import path from 'node:path';
import simpleGit from 'simple-git';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eventBus, type PipelineEventType } from '../src/events/bus.js';
import { renderSubagentFile } from '../src/claude/subagentFiles.js';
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
 * Covers the full loop-close sync chain through the real orchestrator, not any
 * one piece of it in isolation:
 *
 *   triggerRemotePush (code/ -> shared remote)
 *     -> triggerMirrorSync (shared remote -> the "parent checkout" at
 *        MIRROR_REPO_PATH)
 *       -> the *next* loop's preLoopSync/ensureCodeLevelWithRemote (shared
 *          remote -> code/), fetching down before Planning can start.
 *
 * `mirrorSync.integration.test.ts` calls `syncMirror()` directly, never
 * through the orchestrator and never alongside a real push.
 * `remoteAutoPush.integration.test.ts` drives a full stub loop to close but
 * never sets MIRROR_REPO_PATH, so `triggerMirrorSync` is always a no-op there.
 * `preLoopSync.integration.test.ts` covers `ensureCodeLevelWithRemote` against
 * hand-built bare repos, independent of any real push/mirror activity. This
 * file is the missing "all three, for real, back to back" case.
 *
 * This file needs a REAL MIRROR_REPO_PATH/MIRROR_ENABLED/MIRROR_BRANCH/
 * AUTO_PUSH_ENABLED, unlike most of the suite — vitest.config.ts pins
 * MIRROR_REPO_PATH='' globally to protect the developer's own checkout (see
 * that file's comment, and the "backend test suite used to reach the
 * developer's own checkout" trap in CLAUDE.md). config.ts reads these once at
 * import time, so they must be set before any config-aware module is
 * imported — hence the dynamic imports below, following
 * updateRoutes.integration.test.ts's pattern exactly: a static import would be
 * hoisted above these assignments and pick up the disabled defaults, and the
 * whole premise of this file would silently break.
 *
 * Fully offline: every "remote" is a local bare repo under this file's own
 * temp dir, and MIRROR_REPO stands in for the parent checkout.
 */
const ROOT = path.resolve(process.cwd(), 'test', '.tmp-data', 'pushMirrorFetchCycle');
const BARE = path.join(ROOT, 'origin.git');
const MIRROR_REPO = path.join(ROOT, 'mirror-repo');

process.env.MIRROR_REPO_PATH = MIRROR_REPO;
process.env.MIRROR_ENABLED = 'true';
process.env.MIRROR_BRANCH = 'main';
process.env.AUTO_PUSH_ENABLED = 'true';
// Explicitly cleared (not just left unset) so the fixture doesn't depend on
// whether the developer's own backend/.env happens to define a real one —
// dotenv never overrides an already-set variable, so this wins. Unlike
// updateChecker.ts (which has its own `applicableToken` filter that drops a
// tokenEnvVar paired with a non-http(s) URL before it ever reaches
// validateRemoteUrl), orchestrator/mirrorSync.ts's syncMirror/
// triggerMirrorSync pass config.mirrorTokenEnvVar straight through with no
// such filter. BARE/MIRROR_REPO are both local file-path remotes here, so any
// *non-empty* tokenEnvVar — even one this test invents itself, and even one
// naming an env var that doesn't exist — makes validateRemoteUrl reject every
// syncMirror() call outright ("tokenEnvVar requires an https:// (or http://)
// remote URL"). An empty string is falsy, so it takes the same "no token"
// path a real deployment takes when MIRROR_TOKEN_ENV_VAR is unset.
process.env.MIRROR_TOKEN_ENV_VAR = '';
// REMOTE_PUSH_RETRY_BASE_DELAY_MS / MAX_DELAY_MS are already pinned tiny by
// vitest.config.ts globally — no override needed here.

const { buildServer } = await import('../src/api/server.js');
const { syncMirror } = await import('../src/orchestrator/mirrorSync.js');
const { loadState } = await import('../src/orchestrator/orchestrator.js');
const paths = await import('../src/projects/paths.js');
const { getProject } = await import('../src/projects/projectStore.js');

const PROJECT_HAPPY = 'test-push-mirror-fetch-happy';
const PROJECT_DIRTY_MIRROR = 'test-push-mirror-fetch-dirty-mirror';
const PROJECT_PUSH_FAIL = 'test-push-mirror-fetch-push-fail';
const ALL_PROJECT_IDS = [PROJECT_HAPPY, PROJECT_DIRTY_MIRROR, PROJECT_PUSH_FAIL];

async function headOf(repo: string): Promise<string> {
  return (await simpleGit(repo).revparse(['HEAD'])).trim();
}

async function commitFile(repo: string, name: string, body: string, message: string): Promise<string> {
  await fs.writeFile(path.join(repo, name), body, 'utf8');
  const git = simpleGit(repo);
  await git.add(name);
  await git.commit(message);
  return (await git.revparse(['HEAD'])).trim();
}

/** `git --git-dir=<bare> rev-parse <branch>`, matching a bare repo's own on-disk ref. */
async function bareRevParse(bare: string, branch: string): Promise<string> {
  const out = await simpleGit().raw(['--git-dir', bare, 'rev-parse', branch]);
  return out.trim();
}

/**
 * Rebuilds BARE and MIRROR_REPO from scratch, sharing one root commit, so
 * every push/pull between code/, BARE, and MIRROR_REPO in the test that
 * follows is a genuine fast-forward rather than an unrelated-history refusal.
 * Run before every case (not just once) since case 3 deletes BARE outright.
 */
async function seedSharedHistory(): Promise<void> {
  // 1. Seed BARE with one commit via a throwaway clone, *before* it is ever
  //    attached to a project.
  await fs.rm(BARE, RM_RESILIENT);
  await fs.mkdir(BARE, { recursive: true });
  await simpleGit(BARE).init(true, ['--initial-branch=main']);

  const seedClone = path.join(ROOT, 'seed-clone');
  await fs.rm(seedClone, RM_RESILIENT);
  await simpleGit().clone(BARE, seedClone);
  await simpleGit(seedClone).addConfig('user.email', 'test@example.com');
  await simpleGit(seedClone).addConfig('user.name', 'Test');
  await commitFile(seedClone, 'seed.txt', 'seed\n', 'seed');
  await simpleGit(seedClone).push(['origin', 'main']);
  await fs.rm(seedClone, RM_RESILIENT);

  // 2. Clone BARE into MIRROR_REPO so it shares the same root commit.
  await fs.rm(MIRROR_REPO, RM_RESILIENT);
  await simpleGit().clone(BARE, MIRROR_REPO);
  await simpleGit(MIRROR_REPO).addConfig('user.email', 'test@example.com');
  await simpleGit(MIRROR_REPO).addConfig('user.name', 'Test');
}

async function createProjectViaApi(app: FastifyInstance, id: string, name: string): Promise<void> {
  const res = await app.inject({ method: 'POST', url: '/api/projects', payload: { name, description: 'fixture' } });
  expect(res.statusCode).toBe(201);
  expect(res.json().id).toBe(id);
}

/**
 * Attaches `bareUrl` as the project's remote through the real routes.
 *
 * DEVIATION FROM THE ORIGINAL PLAN: the plan for this test assumed
 * `PUT /:id/remote` itself runs the real `adoptRemote` path when the remote
 * already has commits and code/ doesn't. Reading api/routes/remote.ts shows
 * that isn't so — `PUT /:id/remote` only records `project.json`'s remote
 * config and points code/'s local git remote at the URL (`setRemoteUrl`); it
 * never touches code/'s commit history. The only two places that actually
 * call `adoptRemote` are `POST /api/projects`'s create-with-remote flow (a
 * `remote` block passed at creation time) and the standalone
 * `POST /:id/remote/adopt` route. Since this fixture creates the project
 * first and attaches the remote after (per the spec, so BARE can be seeded
 * with history before it's ever referenced), the standalone adopt route is
 * the one that exercises the real `adoptRemote` code path here — so this
 * helper calls both routes in sequence, matching what a human using the GUI's
 * "attach remote to an existing project with history" flow would also do.
 */
async function attachRemote(
  app: FastifyInstance,
  projectId: string,
  bareUrl: string,
  autoPush: boolean,
): Promise<void> {
  const put = await app.inject({
    method: 'PUT',
    url: `/api/projects/${projectId}/remote`,
    payload: { url: bareUrl, branch: 'main', autoPush },
  });
  expect(put.statusCode).toBe(200);

  const adopt = await app.inject({
    method: 'POST',
    url: `/api/projects/${projectId}/remote/adopt`,
  });
  expect(adopt.statusCode).toBe(200);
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
    description: 'A stub agent for push/mirror/fetch cycle tests.',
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
 * starts BUGFIX, runs `beforeBugfixCompletes` (e.g. committing a file into
 * code/, or deleting the bare repo out from under the push), then
 * stub-completes BUGFIX, which closes the loop and fires the fire-and-forget
 * auto-push and mirror-sync triggers. Returns the raw complete-stub HTTP
 * response so callers can assert the pipeline itself never stalled or errored.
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
 * Auto-push fires from `completeStage` fire-and-forget — it has not
 * necessarily landed by the time complete-stub's HTTP response returns. Poll
 * project.json for the effect instead of a fixed sleep.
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

/**
 * `triggerMirrorSync` is fire-and-forget too, fired right after
 * `triggerRemotePush`. Poll MIRROR_REPO's own HEAD (a git-level fact) rather
 * than the mirror_sync event, so case 1 stays robust against event timing.
 */
async function waitForMirrorHead(expectedSha: string, timeoutMs = 5000): Promise<string> {
  const start = Date.now();
  let last = '';
  while (Date.now() - start < timeoutMs) {
    last = await headOf(MIRROR_REPO).catch(() => '');
    if (last === expectedSha) return last;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for MIRROR_REPO HEAD to reach ${expectedSha} (last seen: ${last})`);
}

/**
 * Thin wrapper around eventBus.subscribe for the mirror_sync assertions in
 * cases 2 and 3 only — case 1 relies solely on git-level polling. Always
 * unsubscribes in a `finally`, regardless of whether the event arrived or the
 * wait timed out, since this event-capture pattern is new to this suite and
 * must not leak listeners across tests.
 */
async function waitForEvent<T = unknown>(projectId: string, type: PipelineEventType, timeoutMs = 5000): Promise<T> {
  let unsubscribe: () => void = () => undefined;
  const eventPromise = new Promise<T>((resolve) => {
    unsubscribe = eventBus.subscribe(projectId, (event) => {
      if (event.type === type) resolve(event.data as T);
    });
  });
  try {
    return await Promise.race([
      eventPromise,
      new Promise<T>((_, reject) => {
        setTimeout(
          () => reject(new Error(`timed out waiting for ${type} event on project ${projectId}`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    unsubscribe();
  }
}

describe('push -> mirror -> fetch cycle: remoteSync.ts + mirrorSync.ts + preLoopSync.ts through the real orchestrator', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    for (const id of ALL_PROJECT_IDS) {
      await fs.rm(paths.projectDir(id), RM_RESILIENT);
    }
    await fs.rm(ROOT, RM_RESILIENT);
    await fs.mkdir(ROOT, { recursive: true });

    app = await buildServer();
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
    for (const id of ALL_PROJECT_IDS) {
      await fs.rm(paths.projectDir(id), RM_RESILIENT);
    }
    await fs.rm(ROOT, RM_RESILIENT);
  });

  beforeEach(async () => {
    await seedSharedHistory();
  });

  it('pushes to the shared remote, mirror-syncs down into the parent checkout, and the next loop fetches it back into code/', async () => {
    await createProjectViaApi(app, PROJECT_HAPPY, 'Test Push Mirror Fetch Happy');
    await attachRemote(app, PROJECT_HAPPY, BARE, true);

    let sha = '';
    const res = await driveLoopToClose(app, PROJECT_HAPPY, 'Loop one', async () => {
      sha = await commitFileInCode(PROJECT_HAPPY, 'work.txt', 'bugfix-stage work\n', 'feat: work committed in bugfix');
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().currentStage).toBe('IDEATION');
    expect(res.json().currentStatus).toBe('pending');

    // Auto-push: code/ -> BARE.
    const lastPush = await waitForLastPush(PROJECT_HAPPY);
    expect(lastPush.ok).toBe(true);
    expect(lastPush.sha).toBe(sha);
    expect(await bareRevParse(BARE, 'main')).toBe(sha);

    // Mirror-sync: BARE -> MIRROR_REPO. Git-level poll only, per this file's
    // design — no event subscription in this case.
    expect(await waitForMirrorHead(sha)).toBe(sha);

    // Stand in for a human committing directly into the parent checkout, then
    // publishing it up through the real syncMirror() (nothing else in the app
    // does this automatically).
    const humanSha = await commitFile(MIRROR_REPO, 'human-work.txt', 'from a human, in the parent checkout\n', 'chore: human edit in parent checkout');
    const syncResult = await syncMirror({ repoPath: MIRROR_REPO, branch: 'main' });
    expect(syncResult.pushed).toBe(true);
    expect(syncResult.head).toBe(humanSha);
    expect(await bareRevParse(BARE, 'main')).toBe(humanSha);

    // preLoopSync/ensureCodeLevelWithRemote: BARE -> code/, run for real
    // inside POST /:id/loops, before Planning can start.
    await startLoop(app, PROJECT_HAPPY, 'Loop two');
    expect(await headOf(paths.codeDir(PROJECT_HAPPY))).toBe(humanSha);
  });

  it('push succeeds but mirror-sync skips (dirty parent checkout) without disturbing it', async () => {
    await createProjectViaApi(app, PROJECT_DIRTY_MIRROR, 'Test Push Mirror Fetch Dirty Mirror');
    await attachRemote(app, PROJECT_DIRTY_MIRROR, BARE, true);

    // Write the uncommitted scratch file into MIRROR_REPO BEFORE the first
    // stage of the loop starts (not mid-loop). orchestrator/strayWriteGuard.ts's
    // noteStageBaseline snapshots MIRROR_REPO_PATH's dirty state at every
    // stage *start* (see orchestrator.ts's startStage) — if the dirt appears
    // before any stage starts, every stage's baseline already includes it, so
    // checkStrayWrites can never misreport it as a stray write caused by that
    // stage. Introducing it mid-loop (e.g. inside BUGFIX's
    // beforeBugfixCompletes hook) would instead be invisible to PLANNING's/
    // AGENT_DESIGN's/IMPLEMENTATION's baselines and get flagged as a stray
    // write by whichever stage ran after it appeared — a different, unwanted
    // signal from the one this case is actually testing.
    await fs.writeFile(path.join(MIRROR_REPO, 'scratch.txt'), 'in progress\n', 'utf8');
    const mirrorHeadBefore = await headOf(MIRROR_REPO);

    const mirrorSyncEvent = waitForEvent<{ pulled: boolean; pushed: boolean; skipped?: string; error?: string }>(
      PROJECT_DIRTY_MIRROR,
      'mirror_sync',
    );

    let sha = '';
    const res = await driveLoopToClose(app, PROJECT_DIRTY_MIRROR, 'Loop dirty mirror', async () => {
      sha = await commitFileInCode(PROJECT_DIRTY_MIRROR, 'work.txt', 'bugfix-stage work\n', 'feat: work committed in bugfix');
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().currentStage).toBe('IDEATION');
    expect(res.json().currentStatus).toBe('pending');

    // Auto-push still succeeds — the dirty tree is in the parent checkout, not code/.
    const lastPush = await waitForLastPush(PROJECT_DIRTY_MIRROR);
    expect(lastPush.ok).toBe(true);
    expect(lastPush.sha).toBe(sha);
    expect(await bareRevParse(BARE, 'main')).toBe(sha);

    // Mirror-sync must report the dirty-skip, and never even attempt a fetch/merge.
    const event = await mirrorSyncEvent;
    expect(event.pulled).toBe(false);
    expect(event.pushed).toBe(false);
    expect(event.skipped).toBe('dirty');

    // Cross-check at the git level too, so the assertion doesn't rest solely
    // on the event: MIRROR_REPO's HEAD is exactly what it was before the loop
    // closed, and the scratch file is still there, untouched.
    expect(await headOf(MIRROR_REPO)).toBe(mirrorHeadBefore);
    expect(await fs.readFile(path.join(MIRROR_REPO, 'scratch.txt'), 'utf8')).toBe('in progress\n');
  });

  it('push fails (bare repo deleted mid-BUGFIX) and mirror-sync has nothing reachable to publish, without stalling completeStage', async () => {
    await createProjectViaApi(app, PROJECT_PUSH_FAIL, 'Test Push Mirror Fetch Push Fail');
    await attachRemote(app, PROJECT_PUSH_FAIL, BARE, true);

    const mirrorHeadBefore = await headOf(MIRROR_REPO);

    const mirrorSyncEvent = waitForEvent<{ pulled: boolean; pushed: boolean; error?: string }>(
      PROJECT_PUSH_FAIL,
      'mirror_sync',
    );

    const res = await driveLoopToClose(app, PROJECT_PUSH_FAIL, 'Loop push fail', async () => {
      await commitFileInCode(PROJECT_PUSH_FAIL, 'work.txt', 'work that will fail to push\n', 'feat: work committed before failure');
      // Delete the shared remote out from under both the push and the mirror
      // fetch that follows it, mid-test — mirrors
      // remoteAutoPush.integration.test.ts's PROJECT_FAIL pattern.
      await fs.rm(BARE, RM_RESILIENT);
    });

    // Neither fire-and-forget trigger may throw into, or stall, completeStage.
    expect(res.statusCode).toBe(200);
    expect(res.json().currentStage).toBe('IDEATION');
    expect(res.json().currentStatus).toBe('pending');

    const state = await loadState(PROJECT_PUSH_FAIL);
    expect(state?.currentStage).toBe('IDEATION');
    expect(state?.currentStatus).toBe('pending');

    // Auto-push fails against the now-missing remote. "unreachable" is
    // deliberately non-retryable (git's own unreachable-remote error text is
    // textually indistinguishable from a transient blip), so it fails on the
    // first attempt.
    const lastPush = await waitForLastPush(PROJECT_PUSH_FAIL);
    expect(lastPush.ok).toBe(false);
    expect(lastPush.kind).toBe('unreachable');
    expect(lastPush.retrying).toBeFalsy();
    expect(lastPush.attempts).toBe(1);
    expect(typeof lastPush.error).toBe('string');
    expect(lastPush.error!.length).toBeGreaterThan(0);

    // Mirror-sync's own remote (MIRROR_REPO's "origin", also BARE) is
    // unreachable too, so it must report failure honestly rather than a false
    // pull/push success.
    const event = await mirrorSyncEvent;
    expect(event.pulled).toBe(false);
    expect(event.pushed).toBe(false);
    expect(typeof event.error).toBe('string');
    expect(event.error!.length).toBeGreaterThan(0);

    // MIRROR_REPO itself is untouched — the failed fetch never got as far as
    // changing anything on disk.
    expect(await headOf(MIRROR_REPO)).toBe(mirrorHeadBefore);
  });
});
