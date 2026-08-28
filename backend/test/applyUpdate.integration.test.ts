import fs from 'node:fs/promises';
import path from 'node:path';
import simpleGit from 'simple-git';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { applyUpdate, readUpdateStatus, writeUpdateStatus } from '../src/update/applyUpdate.js';

// Covers update/applyUpdate.ts — the safety gate. The property every test here
// exists to protect: nothing that can fail happens after the fast-forward, so a
// rejected update leaves the running checkout byte-for-byte as it was.
//
// Offline like the rest of the git tests. Verification commands are injected as
// trivial `node -e` invocations, so the suite never shells out to npm.
const ROOT = path.resolve(process.cwd(), 'test', '.tmp-data', 'applyUpdate');
const BARE = path.join(ROOT, 'origin.git');
const LIVE = path.join(ROOT, 'live-repo');
const OTHER = path.join(ROOT, 'other-clone');
const STATUS = path.join(ROOT, 'status.json');

const PASSES = 'node -e "process.exit(0)"';
const FAILS = 'node -e "console.error(\'verification blew up\'); process.exit(1)"';
// Only satisfiable from a tree that actually contains the incoming commit —
// proves the worktree is checked out at the target sha, not at HEAD.
const NEEDS_INCOMING_FILE = 'node -e "require(\'fs\').readFileSync(\'incoming.txt\')"';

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

/** Push one commit from the other clone and return its sha — the update to be taken. */
async function publishUpdate(): Promise<string> {
  const sha = await commitFile(OTHER, 'incoming.txt', 'new code\n', 'the incoming change');
  await simpleGit(OTHER).push(['origin', 'main']);
  return sha;
}

function baseOptions() {
  return {
    repoPath: LIVE,
    branch: 'main',
    statusPath: STATUS,
    installDeps: false,
    verifyCommands: [PASSES],
  };
}

async function worktreeCount(repo: string): Promise<number> {
  const raw = await simpleGit(repo).raw(['worktree', 'list', '--porcelain']);
  return raw.split('\n').filter((l) => l.startsWith('worktree ')).length;
}

describe('apply update: update/applyUpdate.ts', () => {
  beforeAll(async () => {
    await fs.rm(ROOT, { recursive: true, force: true });
  });

  afterAll(async () => {
    await fs.rm(ROOT, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await fs.rm(ROOT, { recursive: true, force: true });
    await fs.mkdir(BARE, { recursive: true });
    await simpleGit(BARE).init(true, ['--initial-branch=main']);

    await fs.mkdir(LIVE, { recursive: true });
    const git = simpleGit(LIVE);
    await git.init(false, ['--initial-branch=main']);
    await git.addConfig('user.email', 'test@example.com');
    await git.addConfig('user.name', 'Test');
    await commitFile(LIVE, 'seed.txt', 'seed\n', 'seed');
    await git.addRemote('origin', BARE);
    await git.push(['origin', 'main']);

    await simpleGit().clone(BARE, OTHER);
    await simpleGit(OTHER).addConfig('user.email', 'test@example.com');
    await simpleGit(OTHER).addConfig('user.name', 'Test');
  });

  it('fast-forwards onto the incoming commit once verification passes', async () => {
    const target = await publishUpdate();

    const result = await applyUpdate({ ...baseOptions(), expectedTargetSha: target });

    expect(result.ok).toBe(true);
    expect(result.phase).toBe('applied');
    expect(await headOf(LIVE)).toBe(target);
    expect(await fs.readFile(path.join(LIVE, 'incoming.txt'), 'utf8')).toBe('new code\n');
  });

  it('verifies against the incoming code, not the code already checked out', async () => {
    const target = await publishUpdate();

    // This command can only succeed in a tree containing the incoming file, and
    // the live checkout does not contain it until the merge at the very end.
    const result = await applyUpdate({
      ...baseOptions(),
      expectedTargetSha: target,
      verifyCommands: [NEEDS_INCOMING_FILE],
    });

    expect(result.ok).toBe(true);
    expect(await headOf(LIVE)).toBe(target);
  });

  it('leaves the running checkout untouched when verification fails', async () => {
    const before = await headOf(LIVE);
    const target = await publishUpdate();

    const result = await applyUpdate({
      ...baseOptions(),
      expectedTargetSha: target,
      verifyCommands: [PASSES, FAILS],
    });

    expect(result.ok).toBe(false);
    expect(result.phase).toBe('failed');
    expect(result.kind).toBe('verification-failed');
    // The whole point: the server is still running exactly the code it was.
    expect(await headOf(LIVE)).toBe(before);
    await expect(fs.stat(path.join(LIVE, 'incoming.txt'))).rejects.toThrow();
  });

  it('reports which command failed and what it printed', async () => {
    const target = await publishUpdate();

    const result = await applyUpdate({
      ...baseOptions(),
      expectedTargetSha: target,
      verifyCommands: [PASSES, FAILS],
    });

    expect(result.verification).toHaveLength(2);
    expect(result.verification[0]).toMatchObject({ command: PASSES, ok: true });
    expect(result.verification[1]).toMatchObject({ command: FAILS, ok: false });
    expect(result.verification[1]!.output).toContain('verification blew up');
  });

  it('removes the verification worktree whether it passed or failed', async () => {
    const target = await publishUpdate();

    await applyUpdate({ ...baseOptions(), expectedTargetSha: target, verifyCommands: [FAILS] });
    expect(await worktreeCount(LIVE)).toBe(1);

    await applyUpdate({ ...baseOptions(), expectedTargetSha: target });
    expect(await worktreeCount(LIVE)).toBe(1);
  });

  it('refuses when the remote moved on from the commit the user approved', async () => {
    const approved = await publishUpdate();
    const before = await headOf(LIVE);
    await commitFile(OTHER, 'later.txt', 'later\n', 'a commit the user never saw');
    await simpleGit(OTHER).push(['origin', 'main']);

    const result = await applyUpdate({ ...baseOptions(), expectedTargetSha: approved });

    expect(result.ok).toBe(false);
    expect(result.kind).toBe('target-moved');
    expect(await headOf(LIVE)).toBe(before);
  });

  it('refuses while the checkout has uncommitted work', async () => {
    const target = await publishUpdate();
    const before = await headOf(LIVE);
    await fs.writeFile(path.join(LIVE, 'scratch.txt'), 'in progress\n', 'utf8');

    const result = await applyUpdate({ ...baseOptions(), expectedTargetSha: target });

    expect(result.ok).toBe(false);
    expect(result.kind).toBe('blocked');
    expect(result.blockers).toContain('dirty');
    expect(await headOf(LIVE)).toBe(before);
    expect(await fs.readFile(path.join(LIVE, 'scratch.txt'), 'utf8')).toBe('in progress\n');
  });

  it('refuses a blocker the caller supplies, such as a stage still running', async () => {
    const target = await publishUpdate();
    const before = await headOf(LIVE);

    const result = await applyUpdate({
      ...baseOptions(),
      expectedTargetSha: target,
      extraBlockers: ['stage-running'],
    });

    expect(result.ok).toBe(false);
    expect(result.kind).toBe('blocked');
    expect(result.blockers).toContain('stage-running');
    expect(await headOf(LIVE)).toBe(before);
  });

  it('reads back an applied update after the restart the merge causes', async () => {
    const target = await publishUpdate();
    await applyUpdate({ ...baseOptions(), expectedTargetSha: target });

    const status = await readUpdateStatus(STATUS, LIVE);

    expect(status?.phase).toBe('applied');
    expect(status?.toSha).toBe(target);
  });

  it('reconciles a status write cut short by the restart against the actual HEAD', async () => {
    // The merge hot-reloads the server, so the final `applied` write can be lost
    // mid-flight. Git, not the truncated record, is the source of truth.
    const target = await publishUpdate();
    await applyUpdate({ ...baseOptions(), expectedTargetSha: target });
    await writeUpdateStatus(STATUS, {
      phase: 'applying',
      fromSha: 'whatever',
      toSha: target,
      startedAt: new Date().toISOString(),
      verification: [],
    });

    const status = await readUpdateStatus(STATUS, LIVE);

    expect(status?.phase).toBe('applied');
  });

  it('does not report an interrupted update as applied when HEAD never moved', async () => {
    const target = await publishUpdate();
    await writeUpdateStatus(STATUS, {
      phase: 'applying',
      fromSha: await headOf(LIVE),
      toSha: target,
      startedAt: new Date().toISOString(),
      verification: [],
    });

    const status = await readUpdateStatus(STATUS, LIVE);

    expect(status?.phase).toBe('applying');
  });
});
