import fs from 'node:fs/promises';
import { createIdeationEntry } from '../projects/ideationStore.js';
import * as paths from '../projects/paths.js';
import { projectExists } from '../projects/projectStore.js';
import type { BugReportsSubmission, IdeationEntry } from '../projects/schemas.js';
import { writeFileAtomic } from '../utils/atomicFile.js';
import { logger } from '../utils/logger.js';

/**
 * Persists a Bug Hunt run's findings: an append to the raw `bug-hunt-raw.jsonl`
 * audit log (mirroring `suggestions-raw.jsonl`), one `kind: 'bug',
 * source: 'bug_hunt'` entry per finding in the ideation inbox — composed the
 * same way the human bug-report route (`POST /:id/ideation/bugs`) composes its
 * body, so both paths render identically — and an overwrite of
 * `watcher/last-bug-hunt.json` with this run's outcome.
 *
 * The success record is `{ ok: true, at, headSha, bugsFound }`. It is never
 * removed by a later *failed* run: failures go to a separate file
 * (`recordBugHuntFailure`), so the last successful hunt's `bugsFound` survives.
 */
export async function recordBugReports(
  projectId: string,
  headSha: string | undefined,
  submission: BugReportsSubmission,
): Promise<IdeationEntry[]> {
  await fs.mkdir(paths.watcherDir(projectId), { recursive: true });

  const scannedAt = new Date().toISOString();
  if (submission.bugs.length > 0) {
    const raw = submission.bugs
      .map((b) => JSON.stringify({ ...b, headSha, scannedAt }))
      .join('\n');
    await fs.appendFile(paths.bugHuntRawJsonlPath(projectId), `${raw}\n`, 'utf8');
  }

  const created: IdeationEntry[] = [];
  for (const bug of submission.bugs) {
    const body = `## What's the bug?\n\n${bug.description}\n\n## What triggered it?\n\n${bug.trigger}`;
    created.push(
      await createIdeationEntry(projectId, {
        title: bug.title,
        body,
        source: 'bug_hunt',
        kind: 'bug',
      }),
    );
  }

  await writeFileAtomic(
    paths.lastBugHuntPath(projectId),
    JSON.stringify({ ok: true, at: scannedAt, headSha, bugsFound: created.length }, null, 2),
  );

  return created;
}

/**
 * Records a *failed* Bug Hunt run as `{ ok: false, at, headSha?, error }` in
 * `watcher/last-bug-hunt-error.json`, so the "Last hunt: …" line survives a
 * page reload instead of only existing as a transient SSE event. `headSha` is
 * the commit the run died on — the generator resolves HEAD before the SDK call
 * and hands it to its failure path — and is absent only when the run failed at
 * or before resolving it.
 *
 * Deliberately a separate file from `last-bug-hunt.json`: a failure must not
 * erase the last successful run's `bugsFound`. The read route returns whichever
 * of the two records has the later `at`.
 *
 * Never throws. It runs on the failure path of a run that is already failing
 * (the generator awaits it inside its `.catch` before rethrowing the original
 * error), so a write problem here must not mask the real cause.
 *
 * It also refuses to write for a project that no longer exists. This write is
 * the one place in the Bug Hunt path that can *create* a project directory
 * (`mkdir -p` on `watcher/`), and it runs on the failure path — which is
 * exactly where an in-flight hunt lands when `DELETE /:id` removes the tree out
 * from under it, or when a caller asks for a hunt on an id that was never a
 * project at all. Without this check, either case resurrects a phantom
 * `data/projects/<id>/` that `listProjects` then logs as an unreadable project
 * directory forever. It narrows the documented fire-and-forget deletion race
 * rather than closing it — nothing can cancel the run itself.
 */
export async function recordBugHuntFailure(
  projectId: string,
  error: string,
  headSha?: string,
): Promise<void> {
  try {
    if (!(await projectExists(projectId))) {
      logger.warn({ projectId }, 'skipping Bug Hunt failure record: project no longer exists');
      return;
    }
    await fs.mkdir(paths.watcherDir(projectId), { recursive: true });
    await writeFileAtomic(
      paths.lastBugHuntErrorPath(projectId),
      JSON.stringify({ ok: false, at: new Date().toISOString(), headSha, error }, null, 2),
    );
  } catch (err) {
    logger.warn({ projectId, err }, 'failed to record Bug Hunt failure (non-fatal)');
  }
}
