import fs from 'node:fs/promises';
import { createIdeationEntry } from '../projects/ideationStore.js';
import * as paths from '../projects/paths.js';
import type { IdeationEntry, SuggestionsSubmission } from '../projects/schemas.js';

/**
 * Persists a scan's suggestions: an append to the raw `suggestions-raw.jsonl`
 * audit log, plus one `status: pending, source: suggestion` entry per suggestion
 * in the ideation inbox, where it sits alongside human-authored ideas until
 * someone promotes it into a loop.
 */
export async function recordSuggestions(
  projectId: string,
  fromCommits: string[],
  submission: SuggestionsSubmission,
): Promise<IdeationEntry[]> {
  if (submission.suggestions.length === 0) return [];

  await fs.mkdir(paths.watcherDir(projectId), { recursive: true });
  const scannedAt = new Date().toISOString();
  const raw = submission.suggestions
    .map((s) => JSON.stringify({ ...s, fromCommits, scannedAt }))
    .join('\n');
  await fs.appendFile(paths.suggestionsRawJsonlPath(projectId), `${raw}\n`, 'utf8');

  const created: IdeationEntry[] = [];
  for (const suggestion of submission.suggestions) {
    created.push(
      await createIdeationEntry(projectId, {
        title: suggestion.title,
        // The rationale rides along in the body so a human deciding whether to
        // promote this can see what in the code prompted it.
        body: `${suggestion.body}\n\n---\n\n_Why this was suggested:_ ${suggestion.rationale}`,
        source: 'suggestion',
        fromCommits,
      }),
    );
  }
  return created;
}
