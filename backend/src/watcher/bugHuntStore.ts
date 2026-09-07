import fs from 'node:fs/promises';
import { createIdeationEntry } from '../projects/ideationStore.js';
import * as paths from '../projects/paths.js';
import type { BugReportsSubmission, IdeationEntry } from '../projects/schemas.js';

/**
 * Persists a Bug Hunt run's findings: an append to the raw `bug-hunt-raw.jsonl`
 * audit log (mirroring `suggestions-raw.jsonl`), one `kind: 'bug',
 * source: 'bug_hunt'` entry per finding in the ideation inbox — composed the
 * same way the human bug-report route (`POST /:id/ideation/bugs`) composes its
 * body, so both paths render identically — and an overwrite of
 * `watcher/last-bug-hunt.json` with this run's outcome.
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

  await fs.writeFile(
    paths.lastBugHuntPath(projectId),
    JSON.stringify({ at: scannedAt, headSha, bugsFound: created.length }, null, 2),
    'utf8',
  );

  return created;
}
