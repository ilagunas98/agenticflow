/**
 * Hard caps on the artifacts that get inlined into a Claude prompt, and the one
 * truncation helper they all share.
 *
 * The pipeline's artifacts are unbounded by nature: an Implementation stage runs
 * up to 100 turns and can leave an arbitrarily large diff behind. Every place
 * that inlines one pays for it in input tokens on every turn of the receiving
 * stage, so each has a cap and every elision is *marked* — a model that can't
 * tell it was handed a partial artifact will reason as though it saw everything.
 */

/** Diffs, and the commit/diffstat bundles that behave like them. */
export const MAX_INLINE_DIFF_CHARS = 24_000;

/** A plan doc inlined into a downstream stage's prompt. */
export const MAX_INLINE_PLAN_CHARS = 24_000;

/** The accumulated knowledge digest. Bounded by construction today (5 entries
 *  per category), but the category count is not, so cap it anyway. */
export const MAX_INLINE_KNOWLEDGE_CHARS = 12_000;

/**
 * Truncates to `max` characters, leaving a marker that names what was cut and
 * how much. Returns the input untouched when it already fits.
 */
export function truncateForPrompt(
  text: string,
  max: number,
  label = 'content',
): string {
  if (text.length <= max) return text;
  const omitted = text.length - max;
  return `${text.slice(0, max)}\n\n[... ${label} truncated: ${omitted.toLocaleString()} of ${text.length.toLocaleString()} characters omitted ...]`;
}
