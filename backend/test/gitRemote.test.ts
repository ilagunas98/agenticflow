import fs from 'node:fs/promises';
import path from 'node:path';
import simpleGit from 'simple-git';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  adoptRemote,
  currentBranch,
  InvalidRemoteUrlError,
  listRemotes,
  pushToRemote,
  RemoteError,
  removeRemote,
  remoteStatus,
  scrubSecrets,
  setRemoteUrl,
  validateRemoteUrl,
  type RemoteTarget,
} from '../src/git/remoteClient.js';

// Unit-level suite over remoteClient.ts. Fully offline: every "remote" here
// is a local bare repo created with `simpleGit().init(true)` under this
// file's own temp dir, and its filesystem path is used as the remote URL.
// This file owns its own subtree of test/.tmp-data (never the shared
// DATA_DIR) and cleans up only that subtree in afterAll.
const ROOT = path.resolve(process.cwd(), 'test', '.tmp-data', 'gitRemote-unit');

async function makePair(label: string): Promise<{ local: string; bare: string }> {
  const local = path.join(ROOT, `${label}-local`);
  const bare = path.join(ROOT, `${label}-bare`);
  await fs.mkdir(local, { recursive: true });
  await fs.mkdir(bare, { recursive: true });

  const localGit = simpleGit(local);
  await localGit.init();
  // Repo-local identity so commits work regardless of the host's global git config.
  await localGit.addConfig('user.name', 'Test User');
  await localGit.addConfig('user.email', 'test@example.com');

  await simpleGit(bare).init(true);

  return { local, bare };
}

async function commitFile(dir: string, filename: string, content: string, message: string): Promise<string> {
  await fs.writeFile(path.join(dir, filename), content, 'utf8');
  const git = simpleGit(dir);
  await git.add(filename);
  await git.commit(message);
  return (await git.revparse(['HEAD'])).trim();
}

/** `git --git-dir=<bare> rev-parse <branch>`, matching a bare repo's own on-disk ref. */
async function bareRevParse(bare: string, branch: string): Promise<string> {
  const out = await simpleGit().raw(['--git-dir', bare, 'rev-parse', branch]);
  return out.trim();
}

async function expectRemoteError(promise: Promise<unknown>, kind: string): Promise<RemoteError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(RemoteError);
    expect((err as RemoteError).kind).toBe(kind);
    return err as RemoteError;
  }
  throw new Error('expected promise to reject with a RemoteError');
}

describe('gitRemote: remoteClient.ts', () => {
  beforeAll(async () => {
    await fs.mkdir(ROOT, { recursive: true });
  });

  afterAll(async () => {
    await fs.rm(ROOT, { recursive: true, force: true });
  });

  describe('setRemoteUrl / removeRemote', () => {
    it('is idempotent: add-then-set-url leaves exactly one remote with the latest URL', async () => {
      const { local, bare } = await makePair('idempotent');
      const otherBare = path.join(ROOT, 'idempotent-other-bare');
      await fs.mkdir(otherBare, { recursive: true });
      await simpleGit(otherBare).init(true);

      await setRemoteUrl(local, 'origin', bare);
      let remotes = await listRemotes(local);
      expect(remotes).toEqual([{ name: 'origin', url: bare }]);

      // Calling again with the same URL must not create a duplicate remote.
      await setRemoteUrl(local, 'origin', bare);
      remotes = await listRemotes(local);
      expect(remotes).toEqual([{ name: 'origin', url: bare }]);

      // Calling with a changed URL must update in place, not add a second remote.
      await setRemoteUrl(local, 'origin', otherBare);
      remotes = await listRemotes(local);
      expect(remotes).toEqual([{ name: 'origin', url: otherBare }]);
    });

    it('removeRemote is idempotent', async () => {
      const { local, bare } = await makePair('remove-idempotent');
      await setRemoteUrl(local, 'origin', bare);
      expect(await listRemotes(local)).toEqual([{ name: 'origin', url: bare }]);

      await removeRemote(local, 'origin');
      expect(await listRemotes(local)).toEqual([]);

      // Removing a remote that's already gone must not throw.
      await expect(removeRemote(local, 'origin')).resolves.toBeUndefined();
      expect(await listRemotes(local)).toEqual([]);
    });
  });

  describe('pushToRemote', () => {
    it('rejects with kind "no-commits" against an unborn HEAD', async () => {
      const { local, bare } = await makePair('unborn');
      const cfg: RemoteTarget = { url: bare, branch: 'main' };
      await expectRemoteError(pushToRemote(local, cfg), 'no-commits');
    });

    it('happy path: pushes the local sha into the bare repo, and leaves .git/config credential-free', async () => {
      const { local, bare } = await makePair('happy');
      const sha = await commitFile(local, 'a.txt', 'hello', 'initial commit');

      const cfg: RemoteTarget = { url: bare, branch: 'main' };
      const result = await pushToRemote(local, cfg);

      expect(result.pushed).toBe(true);
      expect(result.alreadyUpToDate).toBe(false);
      expect(result.sha).toBe(sha);
      expect(result.branch).toBe('main');

      expect(await bareRevParse(bare, 'main')).toBe(sha);

      // Critical secret-safety invariant: the local repo's on-disk git config
      // must only ever contain the clean (credential-free) URL we handed it,
      // never a token. We can't exercise a real https+tokenEnvVar push here
      // without a network host (forbidden by this suite), so we assert the
      // invariant on the file-path remote actually used above: config must
      // contain the bare path verbatim and nothing that looks like a
      // credentialed userinfo section (`://...@`).
      const configRaw = await fs.readFile(path.join(local, '.git', 'config'), 'utf8');
      expect(configRaw).toContain(bare);
      expect(configRaw).not.toMatch(/:\/\/[^\s]*@/);
    });

    it('pushing again with no new commits reports alreadyUpToDate', async () => {
      const { local, bare } = await makePair('up-to-date');
      await commitFile(local, 'a.txt', 'hello', 'initial commit');
      const cfg: RemoteTarget = { url: bare, branch: 'main' };

      await pushToRemote(local, cfg);
      const second = await pushToRemote(local, cfg);
      expect(second.pushed).toBe(false);
      expect(second.alreadyUpToDate).toBe(true);
    });
  });

  describe('remoteStatus', () => {
    it('reports ahead/behind correctly before and after a push, and dirty flips on an uncommitted file', async () => {
      const { local, bare } = await makePair('status');
      const cfg: RemoteTarget = { url: bare, branch: 'main', remoteName: 'origin' };

      // First commit, pushed immediately: local and remote agree.
      await commitFile(local, 'a.txt', 'v1', 'commit 1');
      await pushToRemote(local, cfg);

      let status = await remoteStatus(local, cfg, { fetch: true });
      expect(status.hasUpstreamRef).toBe(true);
      expect(status.ahead).toBe(0);
      expect(status.behind).toBe(0);
      expect(status.dirty).toBe(false);

      // A second local commit, not yet pushed: ahead by 1.
      await commitFile(local, 'b.txt', 'v1', 'commit 2');
      status = await remoteStatus(local, cfg, { fetch: true });
      expect(status.ahead).toBe(1);
      expect(status.behind).toBe(0);

      // Push it: back to ahead 0.
      await pushToRemote(local, cfg);
      status = await remoteStatus(local, cfg, { fetch: true });
      expect(status.ahead).toBe(0);
      expect(status.behind).toBe(0);

      // An uncommitted file flips dirty, without affecting ahead/behind.
      await fs.writeFile(path.join(local, 'untracked.txt'), 'scratch', 'utf8');
      status = await remoteStatus(local, cfg, { fetch: true });
      expect(status.dirty).toBe(true);
      expect(status.ahead).toBe(0);
      expect(status.behind).toBe(0);
    });
  });

  describe('non-fast-forward pushes', () => {
    it('rejects a diverged push, then succeeds with force: true', async () => {
      const { local, bare } = await makePair('nff');
      const cfg: RemoteTarget = { url: bare, branch: 'main' };

      const base = await commitFile(local, 'a.txt', 'v1', 'base commit');
      await pushToRemote(local, cfg);
      const pushedSha = await commitFile(local, 'a.txt', 'v2-remote-side', 'remote-side commit');
      await pushToRemote(local, cfg);
      expect(await bareRevParse(bare, 'main')).toBe(pushedSha);

      // Rewind local back to the base and commit something divergent, so the
      // bare repo's tip (pushedSha) is no longer an ancestor of local HEAD.
      const git = simpleGit(local);
      await git.reset(['--hard', base]);
      const divergedSha = await commitFile(local, 'a.txt', 'v2-local-side', 'diverged commit');
      expect(divergedSha).not.toBe(pushedSha);

      await expectRemoteError(pushToRemote(local, cfg), 'non-fast-forward');
      // The bare repo must still be at the pre-diverged sha: the rejected push landed nothing.
      expect(await bareRevParse(bare, 'main')).toBe(pushedSha);

      const forced = await pushToRemote(local, cfg, { force: true });
      expect(forced.pushed).toBe(true);
      expect(forced.sha).toBe(divergedSha);
      expect(await bareRevParse(bare, 'main')).toBe(divergedSha);
    });
  });

  describe('scrubSecrets', () => {
    const TEST_TOKEN_ENV_VAR = 'GIT_REMOTE_TEST_TOKEN_VALUE';

    it('masks a token resolved from a test-only env var, and masks embedded userinfo', async () => {
      process.env[TEST_TOKEN_ENV_VAR] = 'super-secret-token-xyz';
      try {
        const scrubbed = scrubSecrets(
          'remote: authentication failed for token super-secret-token-xyz on push',
          TEST_TOKEN_ENV_VAR,
        );
        expect(scrubbed).not.toContain('super-secret-token-xyz');
        expect(scrubbed).toContain('***');
      } finally {
        delete process.env[TEST_TOKEN_ENV_VAR];
      }

      // Never leaks into other tests/files: confirm it's gone before proceeding.
      expect(process.env[TEST_TOKEN_ENV_VAR]).toBeUndefined();

      const scrubbedUrl = scrubSecrets('fatal: unable to access https://user:hunter2@example.invalid/repo.git/');
      expect(scrubbedUrl).not.toContain('hunter2');
      expect(scrubbedUrl).toContain('://***@');

      expect(scrubSecrets(undefined)).toBe('');
      expect(scrubSecrets(null)).toBe('');
      expect(scrubSecrets('')).toBe('');
    });

    it('leaves text alone when no token is configured/present', () => {
      expect(scrubSecrets('plain error, nothing secret here')).toBe('plain error, nothing secret here');
      expect(scrubSecrets('plain error', 'SOME_ENV_VAR_NOT_SET')).toBe('plain error');
    });
  });

  describe('validateRemoteUrl', () => {
    it('throws InvalidRemoteUrlError for a URL with embedded credentials', () => {
      expect(() => validateRemoteUrl('https://user:pass@example.invalid/repo.git')).toThrow(
        InvalidRemoteUrlError,
      );
    });

    it('throws InvalidRemoteUrlError for a bare token@host (no password) over https', () => {
      expect(() => validateRemoteUrl('https://sometoken@example.invalid/repo.git')).toThrow(
        InvalidRemoteUrlError,
      );
    });

    it('throws InvalidRemoteUrlError for http:// once a token is configured', () => {
      expect(() => validateRemoteUrl('http://example.invalid/repo.git', { tokenEnvVar: 'X' })).toThrow(
        InvalidRemoteUrlError,
      );
    });

    it('throws InvalidRemoteUrlError for a URL that git could read as an option', () => {
      expect(() => validateRemoteUrl('--upload-pack=touch /tmp/pwned')).toThrow(InvalidRemoteUrlError);
      expect(() => validateRemoteUrl('-u@example.invalid:owner/repo.git')).toThrow(InvalidRemoteUrlError);
    });

    it('accepts https, scp-style, file://, and a plain absolute path', () => {
      expect(() => validateRemoteUrl('https://example.invalid/owner/repo.git')).not.toThrow();
      expect(() => validateRemoteUrl('git@example.invalid:owner/repo.git')).not.toThrow();
      expect(() => validateRemoteUrl('file:///tmp/some/bare/repo.git')).not.toThrow();
      expect(() => validateRemoteUrl(path.join(ROOT, 'some-bare-repo'))).not.toThrow();
    });
  });

  describe('adoptRemote', () => {
    it('refuses a repo that already has commits', async () => {
      const { local, bare } = await makePair('adopt-refuse');
      await commitFile(local, 'a.txt', 'already has history', 'existing commit');

      const cfg: RemoteTarget = { url: bare, branch: 'main' };
      await expectRemoteError(adoptRemote(local, cfg), 'no-commits');

      // Refusal must be purely a local-state guard: it must not have touched
      // the remote config or checked out anything against the bare repo.
      expect(await listRemotes(local)).toEqual([]);
    });
  });

  describe('currentBranch', () => {
    it('is undefined for an unborn HEAD and defined once a commit exists', async () => {
      const { local } = await makePair('current-branch');
      expect(await currentBranch(local)).toBeUndefined();
      await commitFile(local, 'a.txt', 'v1', 'first commit');
      expect(await currentBranch(local)).toBeDefined();
    });
  });
});
