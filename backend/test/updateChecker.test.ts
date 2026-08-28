import fs from 'node:fs/promises';
import path from 'node:path';
import simpleGit from 'simple-git';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { checkForUpdate } from '../src/update/updateChecker.js';

// Covers update/updateChecker.ts — the read-only half of the self-update
// feature: what does the remote have that this checkout doesn't, and is it safe
// to take. Fully offline, exactly like mirrorSync.integration.test.ts: a local
// bare repo stands in for GitHub, LIVE stands in for the checkout the server
// runs from, and OTHER stands in for whoever pushed the update.
const ROOT = path.resolve(process.cwd(), 'test', '.tmp-data', 'updateChecker');
const BARE = path.join(ROOT, 'origin.git');
const LIVE = path.join(ROOT, 'live-repo');
const OTHER = path.join(ROOT, 'other-clone');

async function headOf(repo: string): Promise<string> {
  return (await simpleGit(repo).revparse(['HEAD'])).trim();
}

async function commitFile(repo: string, name: string, body: string, message: string): Promise<string> {
  await fs.mkdir(path.dirname(path.join(repo, name)), { recursive: true });
  await fs.writeFile(path.join(repo, name), body, 'utf8');
  const git = simpleGit(repo);
  await git.add(name);
  await git.commit(message);
  return (await git.revparse(['HEAD'])).trim();
}

describe('update checker: update/updateChecker.ts', () => {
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

  it('reports no update available when both sides already agree', async () => {
    const result = await checkForUpdate({ repoPath: LIVE, branch: 'main' });

    expect(result.available).toBe(false);
    expect(result.behind).toBe(0);
    expect(result.ahead).toBe(0);
    expect(result.commits).toEqual([]);
    expect(result.blockers).toEqual([]);
    expect(result.currentSha).toBe(await headOf(LIVE));
  });

  it('lists the incoming commits, newest last, when the remote is ahead', async () => {
    await commitFile(OTHER, 'a.txt', 'a\n', 'first upstream change');
    const second = await commitFile(OTHER, 'b.txt', 'b\n', 'second upstream change\n\nwith a body');
    await simpleGit(OTHER).push(['origin', 'main']);

    const result = await checkForUpdate({ repoPath: LIVE, branch: 'main' });

    expect(result.available).toBe(true);
    expect(result.behind).toBe(2);
    expect(result.targetSha).toBe(second);
    expect(result.commits.map((c) => c.subject)).toEqual([
      'first upstream change',
      'second upstream change',
    ]);
    expect(result.commits[1]!.body).toBe('with a body');
    expect(result.commits[1]!.shortSha).toBe(second.slice(0, 7));
    expect(result.files.sort()).toEqual(['a.txt', 'b.txt']);
    // The fetch must not move the live checkout — only a later apply may.
    expect(await headOf(LIVE)).toBe(result.currentSha);
  });

  it('flags a dependency change so the caller knows an install is needed', async () => {
    await commitFile(OTHER, 'package-lock.json', '{}\n', 'bump a dependency');
    await simpleGit(OTHER).push(['origin', 'main']);

    const result = await checkForUpdate({ repoPath: LIVE, branch: 'main' });

    expect(result.depsChanged).toBe(true);
  });

  it('does not flag a dependency change for an ordinary code commit', async () => {
    await commitFile(OTHER, 'src/thing.ts', 'export const x = 1;\n', 'add a thing');
    await simpleGit(OTHER).push(['origin', 'main']);

    const result = await checkForUpdate({ repoPath: LIVE, branch: 'main' });

    expect(result.depsChanged).toBe(false);
  });

  it('blocks on a dirty working tree rather than offering an update that would clobber it', async () => {
    await commitFile(OTHER, 'a.txt', 'a\n', 'upstream change');
    await simpleGit(OTHER).push(['origin', 'main']);
    await fs.writeFile(path.join(LIVE, 'scratch.txt'), 'in progress\n', 'utf8');

    const result = await checkForUpdate({ repoPath: LIVE, branch: 'main' });

    expect(result.dirty).toBe(true);
    expect(result.blockers).toContain('dirty');
    // Still *reported* as available — the GUI shows what's waiting and says why
    // it can't be taken yet, rather than pretending there's nothing there.
    expect(result.available).toBe(true);
  });

  it('blocks when both sides have moved, and never resolves the divergence itself', async () => {
    await commitFile(OTHER, 'theirs.txt', 'theirs\n', 'their commit');
    await simpleGit(OTHER).push(['origin', 'main']);
    const mine = await commitFile(LIVE, 'mine.txt', 'mine\n', 'my commit');

    const result = await checkForUpdate({ repoPath: LIVE, branch: 'main' });

    expect(result.diverged).toBe(true);
    expect(result.ahead).toBe(1);
    expect(result.behind).toBe(1);
    expect(result.blockers).toContain('diverged');
    expect(await headOf(LIVE)).toBe(mine);
  });

  it('ignores a token env var that could never authenticate to this remote', async () => {
    // MIRROR_TOKEN_ENV_VAR is set for the GitHub remote the mirror normally
    // uses, but the same setting is in play for an ssh or file-path remote,
    // where a token is meaningless. Passing it through would make every check
    // fail validation ("tokenEnvVar requires an https:// URL") and silently
    // report "no update available" forever.
    await commitFile(OTHER, 'a.txt', 'a\n', 'upstream change');
    await simpleGit(OTHER).push(['origin', 'main']);

    const result = await checkForUpdate({ repoPath: LIVE, branch: 'main', tokenEnvVar: 'SOME_TOKEN_VAR' });

    expect(result.fetchError).toBeUndefined();
    expect(result.available).toBe(true);
    expect(result.behind).toBe(1);
  });

  it('reports a missing repo path as a blocker rather than throwing', async () => {
    const result = await checkForUpdate({ repoPath: path.join(ROOT, 'nope'), branch: 'main' });

    expect(result.available).toBe(false);
    expect(result.blockers).toContain('unavailable');
  });

  it('reports a repo with no remote as a blocker rather than throwing', async () => {
    const solo = path.join(ROOT, 'solo');
    await fs.mkdir(solo, { recursive: true });
    const git = simpleGit(solo);
    await git.init(false, ['--initial-branch=main']);
    await git.addConfig('user.email', 'test@example.com');
    await git.addConfig('user.name', 'Test');
    await commitFile(solo, 'seed.txt', 'seed\n', 'seed');

    const result = await checkForUpdate({ repoPath: solo, branch: 'main' });

    expect(result.available).toBe(false);
    expect(result.blockers).toContain('no-remote');
  });
});
