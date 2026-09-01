import type { Project } from '../projects/schemas.js';
import type { StageSpendSummary } from './spendLedger.js';
import { MAX_INLINE_KNOWLEDGE_CHARS, truncateForPrompt } from './promptBudget.js';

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
