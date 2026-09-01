import fs from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  recordSpend,
  readSpendLedger,
  summarizeStageSpendHistory,
  type SpendLedger,
} from '../src/claude/spendLedger.js';
import * as paths from '../src/projects/paths.js';

// Covers claude/spendLedger.ts's summarizeStageSpendHistory: the per-stage
// historical calibration data fed into Planning's prompt (via
// promptSections.ts's tokenHistorySection). It is a pure function over an
// already-loaded ledger, so most cases construct a ledger by hand; one test
// exercises the real recordSpend -> readSpendLedger -> summarize path
// end-to-end against disk.

describe('summarizeStageSpendHistory (pure grouping)', () => {
  it('groups across multiple loops for the same stage, averaging tokens across all runs', () => {
    const ledger: SpendLedger = {
      'loop-0001:AGENT_DESIGN': {
        costUsd: 0.1,
        runs: 1,
        updatedAt: new Date().toISOString(),
        inputTokens: 1000,
        outputTokens: 200,
        cacheReadInputTokens: 500,
        cacheCreationInputTokens: 0,
      },
      'loop-0002:AGENT_DESIGN': {
        costUsd: 0.2,
        runs: 2,
        updatedAt: new Date().toISOString(),
        inputTokens: 3000,
        outputTokens: 400,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 500,
      },
    };

    const summary = summarizeStageSpendHistory(ledger);
    expect(summary).toHaveLength(1);
    const agentDesign = summary[0]!;
    expect(agentDesign.stage).toBe('AGENT_DESIGN');
    expect(agentDesign.runs).toBe(3); // 1 + 2 runs across the two loops
    // Total "input" per the documented convention: inputTokens + cacheReadInputTokens + cacheCreationInputTokens.
    // loop-0001: 1000 + 500 + 0 = 1500; loop-0002: 3000 + 0 + 500 = 3500; total 5000 / 3 runs.
    expect(agentDesign.avgInputTokens).toBe(Math.round(5000 / 3));
    // outputTokens: 200 + 400 = 600 / 3 runs.
    expect(agentDesign.avgOutputTokens).toBe(Math.round(600 / 3));
  });

  it('groups multiple runs recorded within the same loop/stage bucket, since recordSpend accumulates into one record', () => {
    // recordSpend accumulates repeated runs of the same {loop, stage} into a
    // single ledger entry with runs > 1 — this is what that already-summed
    // shape looks like.
    const ledger: SpendLedger = {
      'loop-0001:IMPLEMENTATION': {
        costUsd: 0.5,
        runs: 3,
        updatedAt: new Date().toISOString(),
        inputTokens: 9000,
        outputTokens: 3000,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
      },
    };

    const summary = summarizeStageSpendHistory(ledger);
    expect(summary).toEqual([
      { stage: 'IMPLEMENTATION', avgInputTokens: 3000, avgOutputTokens: 1000, runs: 3 },
    ]);
  });

  it('keeps different stages in separate buckets', () => {
    const ledger: SpendLedger = {
      'loop-0001:PLANNING': {
        costUsd: 0.05,
        runs: 1,
        updatedAt: new Date().toISOString(),
        inputTokens: 2000,
        outputTokens: 500,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
      },
      'loop-0001:BUGFIX': {
        costUsd: 0.05,
        runs: 1,
        updatedAt: new Date().toISOString(),
        inputTokens: 1000,
        outputTokens: 100,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
      },
    };

    const summary = summarizeStageSpendHistory(ledger);
    const stages = summary.map((s) => s.stage).sort();
    expect(stages).toEqual(['BUGFIX', 'PLANNING']);
  });

  it('skips stages with zero recorded runs rather than reporting a misleading average', () => {
    const ledger: SpendLedger = {
      'loop-0001:BUGFIX': {
        costUsd: 0,
        runs: 0,
        updatedAt: new Date().toISOString(),
        inputTokens: 0,
        outputTokens: 0,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
      },
      'loop-0001:PLANNING': {
        costUsd: 0.1,
        runs: 1,
        updatedAt: new Date().toISOString(),
        inputTokens: 1000,
        outputTokens: 100,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
      },
    };

    const summary = summarizeStageSpendHistory(ledger);
    expect(summary.map((s) => s.stage)).toEqual(['PLANNING']);
  });

  it('returns [] for an empty ledger', () => {
    expect(summarizeStageSpendHistory({})).toEqual([]);
  });

  it('ignores malformed keys with no parseable stage segment', () => {
    const ledger = {
      'not-a-valid-key': {
        costUsd: 1,
        runs: 5,
        updatedAt: new Date().toISOString(),
      },
    } as unknown as SpendLedger;

    // 'not-a-valid-key'.split(':')[1] is undefined, so this bucket must be skipped
    // entirely rather than throwing or silently attributing it to some stage.
    expect(summarizeStageSpendHistory(ledger)).toEqual([]);
  });
});

describe('summarizeStageSpendHistory (real ledger on disk)', () => {
  const PROJECT_ID = 'test-spend-history-app';

  beforeAll(async () => {
    await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
  });

  afterAll(async () => {
    await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
  });

  it('reflects real recordSpend accumulation across loops and runs, end-to-end through disk', async () => {
    await recordSpend(PROJECT_ID, 'loop-0001', 'AGENT_DESIGN', 0.1, {
      inputTokens: 1000,
      outputTokens: 200,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
    });
    // A second run of the same {loop, stage} bucket (e.g. a rejection retry).
    await recordSpend(PROJECT_ID, 'loop-0001', 'AGENT_DESIGN', 0.05, {
      inputTokens: 500,
      outputTokens: 100,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
    });
    // A different loop, same stage.
    await recordSpend(PROJECT_ID, 'loop-0002', 'AGENT_DESIGN', 0.2, {
      inputTokens: 1500,
      outputTokens: 300,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
    });
    // A stage that never ran (BUGFIX) is simply absent from the ledger.

    const ledger = await readSpendLedger(PROJECT_ID);
    const summary = summarizeStageSpendHistory(ledger);

    expect(summary).toHaveLength(1);
    const agentDesign = summary[0]!;
    expect(agentDesign.stage).toBe('AGENT_DESIGN');
    expect(agentDesign.runs).toBe(3);
    // total input = 1000 + 500 + 1500 = 3000 / 3 runs = 1000
    expect(agentDesign.avgInputTokens).toBe(1000);
    // total output = 200 + 100 + 300 = 600 / 3 runs = 200
    expect(agentDesign.avgOutputTokens).toBe(200);

    // BUGFIX never ran, so it must not appear at all.
    expect(summary.some((s) => s.stage === 'BUGFIX')).toBe(false);
  });
});
