import type { IdeationEntry, Project } from '../projects/schemas.js';
import type { StageSpendSummary } from './spendLedger.js';
import {
  MAX_INLINE_KNOWLEDGE_CHARS,
  MAX_INLINE_OPEN_BUGS_CHARS,
  MAX_OPEN_BUG_BODY_CHARS,
  MAX_OPEN_BUG_ENTRIES,
  truncateForPrompt,
} from './promptBudget.js';

/**
 * The section builders every stage's context is assembled from.
 *
 * Two reasons these live here rather than inline in `contextAssembly.ts`.
 * First, the obvious one: the project block was written out three times and the
 * knowledge digest four, and they had already drifted (Bugfix's copy silently
 * dropped `techStack`). Second, and the reason it matters beyond tidiness:
 * `contextAssembly` now has to sort every section into a *static* half that is
 * byte-identical across projects and loops and a *dynamic* half that isn't, and
 * that split is only auditable if each section is one named function you can
 * point at. Everything in this file is dynamic by construction — it all closes
 * over project- or loop-specific data.
 */

export const SECTION_SEP = '\n\n---\n\n';

/** Joins the sections that are actually present, dropping empty ones. */
export function joinSections(...sections: Array<string | undefined | false>): string {
  return sections.filter((s): s is string => Boolean(s)).join(SECTION_SEP);
}

export function projectSection(project: Project, opts: { techStack?: boolean } = {}): string {
  const techStack = opts.techStack !== false && project.techStack
    ? `\n\nTech stack: ${project.techStack}`
    : '';
  return `## Project\n\n**${project.name}**\n\n${project.description}${techStack}`;
}

export function knowledgeSection(digest: string | undefined): string | undefined {
  if (!digest) return undefined;
  const body = truncateForPrompt(digest, MAX_INLINE_KNOWLEDGE_CHARS, 'knowledge digest');
  return `## Accumulated knowledge from prior loops\n\n${body}`;
}

/**
 * Reviewer feedback on a rejected stage. `artifact` names the thing that was
 * rejected ("plan", "agent team design", "implementation") so the heading reads
 * naturally per stage.
 */
export function rejectionSection(artifact: string, notes: string | undefined): string | undefined {
  if (!notes) return undefined;
  return (
    `## Your previous ${artifact} was rejected\n\nA human reviewer rejected your last ${artifact} for this ` +
    `loop with this feedback — address it directly:\n\n${notes}`
  );
}

/**
 * Per-stage token averages from this project's own spend ledger, offered as
 * calibration data for Planning's remaining-stage token estimate. Project-
 * specific (it's this project's own history), so it belongs in the dynamic
 * half of a stage's prompt — never before the cache boundary. Returns
 * `undefined` rather than an empty string when there is no history yet, so an
 * empty section never gets joined in.
 */
export function tokenHistorySection(history: StageSpendSummary[]): string | undefined {
  if (history.length === 0) return undefined;
  const lines = history.map(
    (h) => `- **${h.stage}**: avg ~${h.avgInputTokens} input / ~${h.avgOutputTokens} output tokens (${h.runs} run(s))`,
  );
  return `## Historical token usage (this project, prior runs)\n\n${lines.join('\n')}`;
}

/**
 * This project's open bug reports — `status: 'pending'`, `kind: 'bug'` ideation
 * entries, read via `ideationStore.ts`'s `listOpenBugEntries` (the one shared
 * definition of "open bug") — rendered as the Bug Fix stage's work queue.
 *
 * Pure, like every builder here: it formats entries that were already read, so
 * the caller owns the I/O and its own degrade posture.
 *
 * Two details are contract rather than taste, and both are about the list never
 * lying about itself. The entry **id** is rendered verbatim, because
 * `addressedBugIds` on the stage's submission refers back to exactly these
 * strings. And the heading line always states how many of the total it is
 * showing, whichever cap did the eliding — an unmarked elision is the failure
 * `promptBudget.ts` exists to prevent, and here it would additionally make a
 * partial queue read as the whole one to the stage deciding what is left to do.
 *
 * Which is why **both** caps drop whole entries. `MAX_OPEN_BUG_ENTRIES` bounds
 * the count and `MAX_INLINE_OPEN_BUGS_CHARS` bounds the rendered size, and an
 * entry that does not fit the remaining char budget is left out *entirely*
 * rather than sliced: a `truncateForPrompt` over the joined list would cut
 * mid-entry, which can emit a half-written `### idea-00…` heading (a partial id
 * is worse than no id, since it is copyable into `addressedBugIds`) or an entry
 * heading whose body is gone, while the count line went on claiming the full
 * set. The joined result still goes through `truncateForPrompt` as a hard
 * backstop, but with per-entry bodies capped at `MAX_OPEN_BUG_BODY_CHARS` it is
 * unreachable for a single entry and exists only so the budget can never be
 * exceeded by a future change to the heading format.
 *
 * Newest first: `listIdeationEntries` returns filename-sorted (i.e. sequence-
 * ascending) entries, so the list is reversed before either cap is applied — the
 * most recent reports are the ones most likely to concern this loop's change.
 */
export function openBugReportsSection(
  entries: IdeationEntry[],
  opts?: { maxEntries?: number; maxChars?: number },
): string | undefined {
  if (entries.length === 0) return undefined;

  const maxEntries = opts?.maxEntries ?? MAX_OPEN_BUG_ENTRIES;
  const maxChars = opts?.maxChars ?? MAX_INLINE_OPEN_BUGS_CHARS;
  const newestFirst = [...entries].reverse();
  const candidates = newestFirst.slice(0, maxEntries);

  const SEPARATOR = '\n\n';
  const rendered: string[] = [];
  let used = 0;
  for (const e of candidates) {
    const filed = e.createdAt.slice(0, 10);
    const body = truncateForPrompt(e.body.trim(), MAX_OPEN_BUG_BODY_CHARS, 'bug report body');
    const block = `### ${e.id} — ${e.title}   _(source: ${e.source}, filed ${filed})_\n\n${body}`;
    const cost = block.length + (rendered.length ? SEPARATOR.length : 0);
    // Always render at least one entry: a queue that shows nothing at all would
    // be indistinguishable from an empty inbox.
    if (rendered.length && used + cost > maxChars) break;
    rendered.push(block);
    used += cost;
  }

  const countLine =
    rendered.length < newestFirst.length
      ? `Showing ${rendered.length} of ${newestFirst.length} open bug reports (most recent first).`
      : `${rendered.length} open bug report${rendered.length === 1 ? '' : 's'} (most recent first).`;

  const list = truncateForPrompt(rendered.join(SEPARATOR), maxChars, 'open bug reports');

  return `## Open bug reports in this project's inbox\n\n${countLine}\n\n${list}`;
}
