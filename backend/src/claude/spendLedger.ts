import fs from 'node:fs/promises';
import type { Stage } from '../orchestrator/stateMachine.js';
import * as paths from '../projects/paths.js';
import { ZERO_TOKEN_USAGE, type TokenUsage } from './tokenUsage.js';

export interface SpendRecord {
  costUsd: number;
  runs: number;
  updatedAt: string;
  /**
   * Cumulative tokens across every run in this `{loop, stage}` bucket. Optional
   * throughout: ledgers written before token accounting existed still parse,
   * and a missing count reads as 0 (the same shape `remote.lastPush` took when
   * it gained fields). Never load-bearing for the budget check, which stays on
   * cost.
   */
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
}

/** The token half of a record, with absent fields normalised to 0. */
export function spendTokens(record: SpendRecord): TokenUsage {
  return {
    inputTokens: record.inputTokens ?? 0,
    outputTokens: record.outputTokens ?? 0,
    cacheReadInputTokens: record.cacheReadInputTokens ?? 0,
    cacheCreationInputTokens: record.cacheCreationInputTokens ?? 0,
  };
}

type SpendLedger = Record<string, SpendRecord>;

function key(loopId: string, stage: Stage): string {
  return `${loopId}:${stage}`;
}

async function readLedger(projectId: string): Promise<SpendLedger> {
  try {
    return JSON.parse(await fs.readFile(paths.spendJsonPath(projectId), 'utf8')) as SpendLedger;
  } catch {
    return {};
  }
}

/**
 * Accumulated Claude spend per `{loop, stage}`. This is what makes the per-stage
 * `maxBudgetUsd` caps mean something across *retries*: a stage that gets rejected
 * and redone five times keeps adding to the same bucket, so a runaway
 * reject/retry cycle eventually refuses to start rather than quietly billing on.
 * Turn counts are capped by the SDK per invocation (`maxTurns`); this is the
 * cross-invocation half of that story.
 */
export async function recordSpend(
  projectId: string,
  loopId: string,
  stage: Stage,
  costUsd: number,
  tokens: TokenUsage = ZERO_TOKEN_USAGE,
): Promise<SpendRecord> {
  const ledger = await readLedger(projectId);
  const existing = ledger[key(loopId, stage)];
  const prior = existing ? spendTokens(existing) : ZERO_TOKEN_USAGE;
  const updated: SpendRecord = {
    costUsd: (existing?.costUsd ?? 0) + costUsd,
    runs: (existing?.runs ?? 0) + 1,
    updatedAt: new Date().toISOString(),
    inputTokens: prior.inputTokens + tokens.inputTokens,
    outputTokens: prior.outputTokens + tokens.outputTokens,
    cacheReadInputTokens: prior.cacheReadInputTokens + tokens.cacheReadInputTokens,
    cacheCreationInputTokens: prior.cacheCreationInputTokens + tokens.cacheCreationInputTokens,
  };
  ledger[key(loopId, stage)] = updated;

  await fs.mkdir(paths.pipelineDir(projectId), { recursive: true });
  await fs.writeFile(paths.spendJsonPath(projectId), JSON.stringify(ledger, null, 2), 'utf8');
  return updated;
}

export async function getSpend(
  projectId: string,
  loopId: string,
  stage: Stage,
): Promise<SpendRecord> {
  const ledger = await readLedger(projectId);
  return (
    ledger[key(loopId, stage)] ?? {
      costUsd: 0,
      runs: 0,
      updatedAt: new Date(0).toISOString(),
      ...ZERO_TOKEN_USAGE,
    }
  );
}

export async function readSpendLedger(projectId: string): Promise<SpendLedger> {
  return readLedger(projectId);
}
