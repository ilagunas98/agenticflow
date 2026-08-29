import type { ModelUsage, NonNullableUsage } from '@anthropic-ai/claude-agent-sdk';

/**
 * Token counts for a single stage invocation, summed across every model the run
 * touched. The two cache fields are the whole point: without them there is no
 * way to tell a prompt-caching change from a no-op.
 */
export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
}

export const ZERO_TOKEN_USAGE: TokenUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadInputTokens: 0,
  cacheCreationInputTokens: 0,
};

/**
 * Collapses an SDK result's usage into one `TokenUsage`.
 *
 * `modelUsage` is preferred over `usage` on purpose: the SDK documents `usage`
 * as MAIN AGENT LOOP ONLY — it excludes Task/subagent and auxiliary model calls,
 * which for the Implementation stage (whose whole design is delegating to the
 * promoted agent team) is most of the spend. `usage` is only a fallback for a
 * result that carries no per-model breakdown.
 *
 * Returns zeros rather than throwing for empty/absent input, since every test
 * fake yields `{}` and a missing count must never fail a stage.
 */
export function summarizeModelUsage(
  modelUsage?: Record<string, ModelUsage>,
  usage?: NonNullableUsage,
): TokenUsage {
  const entries = Object.values(modelUsage ?? {});
  if (entries.length > 0) {
    return entries.reduce<TokenUsage>(
      (acc, m) => ({
        inputTokens: acc.inputTokens + (m.inputTokens ?? 0),
        outputTokens: acc.outputTokens + (m.outputTokens ?? 0),
        cacheReadInputTokens: acc.cacheReadInputTokens + (m.cacheReadInputTokens ?? 0),
        cacheCreationInputTokens: acc.cacheCreationInputTokens + (m.cacheCreationInputTokens ?? 0),
      }),
      { ...ZERO_TOKEN_USAGE },
    );
  }

  // Fallback: the snake_case Messages-API shape.
  const u = usage as Record<string, unknown> | undefined;
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  return {
    inputTokens: num(u?.input_tokens),
    outputTokens: num(u?.output_tokens),
    cacheReadInputTokens: num(u?.cache_read_input_tokens),
    cacheCreationInputTokens: num(u?.cache_creation_input_tokens),
  };
}

export function addTokenUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadInputTokens: a.cacheReadInputTokens + b.cacheReadInputTokens,
    cacheCreationInputTokens: a.cacheCreationInputTokens + b.cacheCreationInputTokens,
  };
}

/**
 * Share of input tokens that came from cache. `undefined` — never `NaN` — when
 * nothing was read, so callers can render "n/a" instead of a broken percentage.
 */
export function cacheHitRate(t: TokenUsage): number | undefined {
  const total = t.inputTokens + t.cacheReadInputTokens + t.cacheCreationInputTokens;
  if (total === 0) return undefined;
  return t.cacheReadInputTokens / total;
}
