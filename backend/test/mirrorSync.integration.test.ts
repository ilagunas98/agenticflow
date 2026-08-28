import fs from 'node:fs/promises';
import path from 'node:path';
import simpleGit from 'simple-git';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { syncMirror } from '../src/orchestrator/mirrorSync.js';

// Covers orchestrator/mirrorSync.ts, which keeps this repo and the pipeline's
// dev copy of it in step through their shared remote. Fully offline: a local
// bare repo stands in for GitHub, and a temp directory stands in for the real
// working repo. This file owns its own subtree of test/.tmp-data.
const ROOT = path.resolve(process.cwd(), 'test', '.tmp-data', 'mirrorSync');
const BARE = path.join(ROOT, 'origin.git');
const MIRROR_REPO = path.join(ROOT, 'real-repo');
const OTHER = path.join(ROOT, 'other-clone');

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

describe('mirror sync: orchestrator/mirrorSync.ts', () => {
  beforeAll(async () => {
    await fs.rm(ROOT, { recursive: true, force: true });
    await fs.mkdir(BARE, { recursive: true });
    await simpleGit(BARE).init(true, ['--initial-branch=main']);
  });

  afterAll(async () => {
    await fs.rm(ROOT, { recursive: true, force: true });
  });

  beforeEach(async () => {
    // Rebuild both clones from scratch each test, so one test's divergence
    // can't leak into the next.
    await fs.rm(MIRROR_REPO, { recursive: true, force: true });
    await fs.rm(OTHER, { recursive: true, force: true });
    await fs.rm(BARE, { recursive: true, force: true });
    await fs.mkdir(BARE, { recursive: true });
    await simpleGit(BARE).init(true, ['--initial-branch=main']);

    await fs.mkdir(MIRROR_REPO, { recursive: true });
    const git = simpleGit(MIRROR_REPO);
    await git.init(false, ['--initial-branch=main']);
    await git.addConfig('user.email', 'test@example.com');
    await git.addConfig('user.name', 'Test');
    await commitFile(MIRROR_REPO, 'seed.txt', 'seed\n', 'seed');
    await git.addRemote('origin', BARE);
    await git.push(['origin', 'main']);

    await simpleGit().clone(BARE, OTHER);
    await simpleGit(OTHER).addConfig('user.email', 'test@example.com');
    await simpleGit(OTHER).addConfig('user.name', 'Test');
  });

  it('fast-forwards the mirror repo onto commits another clone pushed', async () => {
    const theirSha = await commitFile(OTHER, 'from-dev.txt', 'work\n', 'work from the dev copy');
    await simpleGit(OTHER).push(['origin', 'main']);

    const result = await syncMirror({ repoPath: MIRROR_REPO, branch: 'main' });

    expect(result.pulled).toBe(true);
    expect(result.head).toBe(theirSha);
    expect(await headOf(MIRROR_REPO)).toBe(theirSha);
  });

  it('pushes the mirror repo when it is ahead, so the dev copy can pick it up', async () => {
    const mySha = await commitFile(MIRROR_REPO, 'from-real.txt', 'local\n', 'work from the real repo');

    const result = await syncMirror({ repoPath: MIRROR_REPO, branch: 'main' });

    expect(result.pushed).toBe(true);
    expect((await simpleGit().raw(['--git-dir', BARE, 'rev-parse', 'main'])).trim()).toBe(mySha);
  });

  it('skips entirely when the mirror repo has uncommitted work', async () => {
    await commitFile(OTHER, 'from-dev.txt', 'work\n', 'work from the dev copy');
    await simpleGit(OTHER).push(['origin', 'main']);
    const before = await headOf(MIRROR_REPO);

    await fs.writeFile(path.join(MIRROR_REPO, 'scratch.txt'), 'in progress\n', 'utf8');

    const result = await syncMirror({ repoPath: MIRROR_REPO, branch: 'main' });

    expect(result.skipped).toBe('dirty');
    expect(result.pulled).toBe(false);
    // Crucially the working tree is untouched: a half-finished edit in the
    // user's own repo must never be committed, stashed, or reset by a mirror.
    expect(await headOf(MIRROR_REPO)).toBe(before);
    expect(await fs.readFile(path.join(MIRROR_REPO, 'scratch.txt'), 'utf8')).toBe('in progress\n');
  });

  it('refuses to merge or force when the two sides have genuinely diverged', async () => {
    await commitFile(OTHER, 'theirs.txt', 'theirs\n', 'their commit');
    await simpleGit(OTHER).push(['origin', 'main']);
    const mine = await commitFile(MIRROR_REPO, 'mine.txt', 'mine\n', 'my commit');

    const result = await syncMirror({ repoPath: MIRROR_REPO, branch: 'main' });

    expect(result.skipped).toBe('diverged');
    expect(result.pulled).toBe(false);
    expect(result.pushed).toBe(false);
    // Neither side is clobbered — the local commit survives and the remote
    // keeps theirs, waiting for a human rather than being force-resolved.
    expect(await headOf(MIRROR_REPO)).toBe(mine);
  });

  it('reports up-to-date without touching anything when both sides already agree', async () => {
    const before = await headOf(MIRROR_REPO);
    const result = await syncMirror({ repoPath: MIRROR_REPO, branch: 'main' });

    expect(result.pulled).toBe(false);
    expect(result.pushed).toBe(false);
    expect(result.skipped).toBeUndefined();
    expect(await headOf(MIRROR_REPO)).toBe(before);
  });

  it('reports a missing repo path rather than throwing into the caller', async () => {
    const result = await syncMirror({ repoPath: path.join(ROOT, 'does-not-exist'), branch: 'main' });
    expect(result.skipped).toBe('unavailable');
  });
});
