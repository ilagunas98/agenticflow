import fs from 'node:fs/promises';
import { config } from '../config.js';
import { eventBus } from '../events/bus.js';
import { openOrFindPullRequest, parseGithubRepo } from '../git/githubPullRequest.js';
import {
  currentBranch,
  pushToRemote,
  RemoteError,
  type RemoteTarget,
  scrubSecrets,
  verifyRemote,
} from '../git/remoteClient.js';
import { BlockedPathsError, commitWorkingTree } from '../git/workingTreeCommit.js';
import * as paths from '../projects/paths.js';
import { getProject, recordPullRequest } from '../projects/projectStore.js';
import type { GitRemoteConfig } from '../projects/schemas.js';
import { logger } from '../utils/logger.js';
import type { LoopSummary } from './loopLifecycle.js';
import { triggerRemotePush } from './remoteSync.js';

type LastPullRequest = NonNullable<GitRemoteConfig['lastPullRequest']>;

/**
 * Caller's configured branch, else code/'s current branch, else the remote's
 * own HEAD symref (verifyRemote's `defaultBranch`), else 'main' — the same
 * fallback precedent pushToRemote's own callers use elsewhere in this
 * codebase (see remote.ts / preLoopSync.ts). `configuredBranch` will almost
 * always be set in practice, since `gitRemoteConfigSchema.branch` defaults to
 * 'main' at persistence time, but every step is implemented for the cases
 * that predate that default or bypass it.
 */
async function resolvePrBaseBranch(
  codeDirPath: string,
  target: RemoteTarget,
  configuredBranch: string | undefined,
): Promise<string> {
  if (configuredBranch) return configuredBranch;
  const local = await currentBranch(codeDirPath);
  if (local) return local;
  const verified = await verifyRemote(codeDirPath, target);
  if (verified.defaultBranch) return verified.defaultBranch;
  return 'main';
}

function buildPrBody(loopId: string, loopSummary: LoopSummary): string {
  const lines: string[] = [`Autonomous Mode opened this pull request after loop \`${loopId}\` closed.`];
  if (loopSummary.ideaTitle || loopSummary.ideaId) {
    const idea = [loopSummary.ideaTitle, loopSummary.ideaId ? `(${loopSummary.ideaId})` : undefined]
      .filter(Boolean)
      .join(' ');
    lines.push(`Idea: ${idea}`);
  }
  lines.push(`Transitions: ${loopSummary.transitions}, rejections: ${loopSummary.rejections}.`);
  return lines.join('\n\n');
}

async function recordFailure(
  projectId: string,
  loopId: string,
  branch: string,
  base: string,
  error: string,
): Promise<void> {
  const lastPullRequest: LastPullRequest = {
    at: new Date().toISOString(),
    ok: false,
    branch,
    base,
    trigger: 'loop_completed',
    error,
  };
  await recordPullRequest(projectId, lastPullRequest).catch(() => undefined);
  eventBus.publish({
    type: 'pull_request_opened',
    projectId,
    loopId,
    data: { ok: false, error, branch, base },
  });
}

/**
 * Fire-and-forget publication for an autonomous loop, fired from
 * completeStage's loop-close branch instead of `triggerRemotePush` — a human
 * reviews the result via a PR rather than each step being pushed directly.
 * Modeled directly on `remoteSync.ts`'s `triggerRemotePush`: the real work
 * wrapped in an async IIFE, and the whole body inside a try/catch so a
 * failure here can never throw into, stall, or fail the pipeline stage that
 * triggered it (the same posture the orchestrator agent's stub docstring
 * already promised).
 *
 * Returns the settlement `Promise` (never rejects — every error path is
 * swallowed internally), for the same reason `triggerRemotePush` does:
 * `completeStage`'s autonomous branch chains `triggerMirrorSync` after this
 * settles, because the not-PR-eligible fallback path below still pushes
 * directly to the project's normal branch, and `triggerMirrorSync`'s fetch
 * must not race that push the same way it used to race the non-autonomous
 * direct-push path. Every other caller may still fire it and ignore the
 * return.
 */
export function triggerAutonomousPullRequest(
  projectId: string,
  loopId: string,
  loopSummary: LoopSummary,
): Promise<void> {
  return (async () => {
    try {
      const project = await getProject(projectId);
      if (!config.autoPushEnabled || !project.remote?.autoPush) return;

      const remote = project.remote;
      const githubRepo = parseGithubRepo(remote.url);
      const tokenEnvVar = remote.tokenEnvVar;

      if (!tokenEnvVar || !githubRepo) {
        logger.info(
          {
            projectId,
            loopId,
            hasTokenEnvVar: Boolean(tokenEnvVar),
            parsedGithubRepo: Boolean(githubRepo),
          },
          'autonomous loop is not eligible for a GitHub pull request (needs tokenEnvVar + a github.com remote URL); falling back to a plain push',
        );
        await triggerRemotePush(projectId, 'loop_completed');
        return;
      }

      const codeDirPath = paths.codeDir(projectId);
      const branch = `autonomous/${loopId}`;

      // Same commit-then-push as triggerRemotePush. A blocked credential
      // aborts the whole PR attempt and IS recorded as a failed attempt,
      // exactly like the non-autonomous push path.
      try {
        await commitWorkingTree(projectId);
      } catch (err) {
        if (err instanceof BlockedPathsError) {
          await recordFailure(projectId, loopId, branch, remote.branch, err.message);
          logger.warn(
            { projectId, loopId, blocked: err.blocked },
            'autonomous PR aborted: credential-shaped paths (non-fatal)',
          );
          return;
        }
        throw err;
      }

      const target: RemoteTarget = {
        url: remote.url,
        remoteName: remote.remoteName,
        branch,
        tokenEnvVar: remote.tokenEnvVar,
      };

      try {
        // Never force-push from the pipeline — force is a human-only action.
        // NOTE: this writes `branch.<local>.remote`/`.merge` (inside
        // pushToRemote) pointed at `branch` (autonomous/<loopId>) rather than
        // the project's normal push branch — pushToRemote already creates
        // the remote branch if it doesn't exist, and is reused here
        // unmodified. This temporarily "rewrites" the local branch's
        // upstream tracking config; the next ordinary (non-autonomous) push
        // re-resolves and overwrites those same config keys against the
        // project's real target branch, so it self-heals on its own. This is
        // documented, expected behavior, not a bug to "fix".
        await pushToRemote(codeDirPath, target, { force: false });
      } catch (err) {
        const scrubbed =
          err instanceof RemoteError
            ? scrubSecrets(err.message, remote.tokenEnvVar)
            : scrubSecrets(err instanceof Error ? err.message : String(err), remote.tokenEnvVar);
        await recordFailure(projectId, loopId, branch, remote.branch, scrubbed);
        logger.warn({ projectId, loopId, err: scrubbed }, 'autonomous PR push failed (non-fatal)');
        return;
      }

      const base = await resolvePrBaseBranch(codeDirPath, target, remote.branch);

      const token = process.env[tokenEnvVar];
      if (!token) {
        const error = `Environment variable ${tokenEnvVar} is not set — cannot authenticate to GitHub.`;
        await recordFailure(projectId, loopId, branch, base, error);
        logger.warn({ projectId, loopId, tokenEnvVar }, 'autonomous PR failed: token env var not set (non-fatal)');
        return;
      }

      const prResult = await openOrFindPullRequest({
        owner: githubRepo.owner,
        repo: githubRepo.repo,
        token,
        head: branch,
        base,
        title: `Autonomous: ${loopSummary.ideaTitle ?? loopId}`,
        body: buildPrBody(loopId, loopSummary),
      });

      if (!prResult.ok) {
        await recordFailure(projectId, loopId, branch, base, prResult.error);
        logger.warn({ projectId, loopId, error: prResult.error }, 'autonomous PR open/find failed (non-fatal)');
        return;
      }

      const lastPullRequest: LastPullRequest = {
        at: new Date().toISOString(),
        ok: true,
        url: prResult.url,
        number: prResult.number,
        branch,
        base,
        trigger: 'loop_completed',
      };
      await recordPullRequest(projectId, lastPullRequest);
      eventBus.publish({
        type: 'pull_request_opened',
        projectId,
        loopId,
        data: { ok: true, url: prResult.url, number: prResult.number, branch, base },
      });
      logger.info(
        { projectId, loopId, url: prResult.url, number: prResult.number },
        'autonomous pull request opened',
      );

      // Best-effort durability nicety: patch loop.json so a human can find
      // the PR link on this loop's own permanent record later, since
      // project.json's `remote.lastPullRequest` is overwritten by the next
      // loop's attempt. Never fails the function — this is not the loop's
      // completion artifact, just a convenience mirror of it.
      try {
        const summaryPath = paths.loopSummaryPath(projectId, loopId);
        const raw = await fs.readFile(summaryPath, 'utf8');
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        parsed.pullRequest = { url: prResult.url, number: prResult.number };
        await fs.writeFile(summaryPath, JSON.stringify(parsed, null, 2), 'utf8');
      } catch (err) {
        logger.warn(
          { projectId, loopId, err: err instanceof Error ? err.message : String(err) },
          'failed to patch loop.json with pull request link (non-fatal)',
        );
      }
    } catch (err) {
      logger.warn({ projectId, loopId, err }, 'autonomous PR trigger failed (non-fatal)');
    }
  })();
}
