import { describe, expect, it } from 'vitest';
import {
  addTokenUsage,
  cacheHitRate,
  summarizeModelUsage,
  ZERO_TOKEN_USAGE,
} from '../src/claude/tokenUsage.js';

function modelUsage(partial: Record<string, number>) {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
    webSearchRequests: 0,
    costUSD: 0,
    contextWindow: 0,
    maxOutputTokens: 0,
    ...partial,
  };
}

describe('summarizeModelUsage', () => {
  it('returns zeros for empty input, so a fake result never fails a stage', () => {
    expect(summarizeModelUsage(undefined, undefined)).toEqual(ZERO_TOKEN_USAGE);
    expect(summarizeModelUsage({}, {} as never)).toEqual(ZERO_TOKEN_USAGE);
  });

  it('sums across every model the run touched', () => {
    const tokens = summarizeModelUsage({
      'claude-opus-5': modelUsage({
        inputTokens: 100,
        outputTokens: 10,
        cacheReadInputTokens: 900,
        cacheCreationInputTokens: 50,
      }),
      'claude-haiku-4-5': modelUsage({
        inputTokens: 5,
        outputTokens: 1,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 2,
      }),
    });

    expect(tokens).toEqual({
      inputTokens: 105,
      outputTokens: 11,
      cacheReadInputTokens: 900,
      cacheCreationInputTokens: 52,
    });
  });

  it('falls back to the snake_case usage shape when there is no per-model breakdown', () => {
    const tokens = summarizeModelUsage({}, {
      input_tokens: 42,
      output_tokens: 7,
      cache_read_input_tokens: 21,
      cache_creation_input_tokens: 3,
    } as never);

    expect(tokens).toEqual({
      inputTokens: 42,
      outputTokens: 7,
      cacheReadInputTokens: 21,
      cacheCreationInputTokens: 3,
    });
  });

  it('prefers modelUsage over usage, since usage excludes subagent calls', () => {
    const tokens = summarizeModelUsage({ 'claude-opus-5': modelUsage({ inputTokens: 999 }) }, {
      input_tokens: 1,
    } as never);

    expect(tokens.inputTokens).toBe(999);
  });
});

describe('cacheHitRate', () => {
  it('is undefined rather than NaN when nothing was read', () => {
    expect(cacheHitRate(ZERO_TOKEN_USAGE)).toBeUndefined();
  });

  it('is the cached share of all input tokens', () => {
    expect(
      cacheHitRate({
        inputTokens: 100,
        outputTokens: 0,
        cacheReadInputTokens: 300,
        cacheCreationInputTokens: 100,
      }),
    ).toBeCloseTo(0.6);
  });
});

describe('addTokenUsage', () => {
  it('accumulates field by field', () => {
    const a = { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 3, cacheCreationInputTokens: 4 };
    expect(addTokenUsage(a, a)).toEqual({
      inputTokens: 2,
      outputTokens: 4,
      cacheReadInputTokens: 6,
      cacheCreationInputTokens: 8,
    });
  });
});
