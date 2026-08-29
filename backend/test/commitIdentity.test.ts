import fs from 'node:fs/promises';
import path from 'node:path';
import simpleGit from 'simple-git';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { commitAll, ensureCommitIdentity } from '../src/git/gitClient.js';

// Regression cover for "Author identity unknown", which broke an
// AGENT_DESIGN_REVIEW approval in the wild: agent-team promotion commits inside
// applyReview, so a repo with no author identity fails the review gate itself.
//
// The repos that hit this are the ones the app did NOT `git init` — `seed:self`
// replaces code/ with a clone and `adoptRemote` seeds it from a remote, neither
// of which inherits the repo-local identity createProject sets. Simulated here
// by a bare `git init` with no user config, on a host that may have no global
// one either. This file owns its own subtree under test/.tmp-data.
const ROOT = path.resolve(process.cwd(), 'test', '.tmp-data', 'commit-identity');

async function freshRepoWithoutIdentity(name: string): Promise<string> {
  const dir = path.join(ROOT, name);
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(dir, { recursive: true });
  const git = simpleGit(dir);
  await git.init();
  // Belt and braces: a global identity on the dev box must not mask the bug.
  await git.addConfig('user.useConfigOnly', 'true');
  return dir;
}

describe('commit identity', () => {
  beforeAll(async () => {
    await fs.mkdir(ROOT, { recursive: true });
  });

  afterAll(async () => {
    await fs.rm(ROOT, { recursive: true, force: true });
  });

  it('commitAll succeeds in a repo that has no author identity', async () => {
    const dir = await freshRepoWithoutIdentity('no-identity');
    await fs.writeFile(path.join(dir, 'a.txt'), 'hello', 'utf8');

    const sha = await commitAll(dir, 'first');
    expect(sha).toMatch(/^[0-9a-f]{40}$/);

    const log = await simpleGit(dir).log(['-1']);
    expect(log.latest?.author_email).toBe('pipeline@localhost');
  });

  it('never overwrites an identity the repo already has', async () => {
    const dir = await freshRepoWithoutIdentity('existing-identity');
    const git = simpleGit(dir);
    await git.addConfig('user.name', 'Real Person');
    await git.addConfig('user.email', 'real@example.com');

    await ensureCommitIdentity(dir);

    expect((await git.getConfig('user.name', 'local')).value).toBe('Real Person');
    expect((await git.getConfig('user.email', 'local')).value).toBe('real@example.com');
  });

  it('is idempotent and writes only repo-local config', async () => {
    const dir = await freshRepoWithoutIdentity('idempotent');
    await ensureCommitIdentity(dir);
    await ensureCommitIdentity(dir);

    const git = simpleGit(dir);
    expect((await git.getConfig('user.email', 'local')).value).toBe('pipeline@localhost');
    // The operator's own global config must be untouched by any of this.
    const globalEmail = await git.getConfig('user.email', 'global').catch(() => ({ value: null }));
    expect(globalEmail.value).not.toBe('pipeline@localhost');
  });
});
