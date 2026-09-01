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

export type SpendLedger = Record<string, SpendRecord>;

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
 * Accumulated Claude spend per `{loop, stage}`, across every run of that stage —
 * a stage rejected and redone five times keeps adding to the same bucket.
 *
 * Purely observational: nothing here caps or refuses anything, by design. It is
 * the record an operator watches to notice a reject/retry cycle billing on, and
 * it counts failed runs as well as successful ones, since those cost the same.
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

/** Per-stage token averages across every recorded run of that stage, for this project. */
export interface StageSpendSummary {
  stage: Stage;
  avgInputTokens: number;
  avgOutputTokens: number;
  runs: number;
}

/**
 * Groups the ledger (already loaded — this never reads from disk itself) by
 * stage, parsed off each `"<loopId>:<STAGE>"` key, and averages tokens across
 * every run recorded for that stage across every loop of this project.
 *
 * "Total input" matches the frontend's `tokenTotals` convention
 * (`frontend/src/lib/pipelineMetrics.ts`): `inputTokens + cacheReadInputTokens
 * + cacheCreationInputTokens`. Stages with zero runs are skipped rather than
 * reported as a misleading average of nothing.
 */
export function summarizeStageSpendHistory(ledger: SpendLedger): StageSpendSummary[] {
  const totals = new Map<Stage, { input: number; output: number; runs: number }>();
  for (const [key, record] of Object.entries(ledger)) {
    const stage = key.split(':')[1] as Stage | undefined;
    if (!stage) continue;
    const existing = totals.get(stage) ?? { input: 0, output: 0, runs: 0 };
    const tokens = spendTokens(record);
    existing.input += tokens.inputTokens + tokens.cacheReadInputTokens + tokens.cacheCreationInputTokens;
    existing.output += tokens.outputTokens;
    existing.runs += record.runs;
    totals.set(stage, existing);
  }

  const out: StageSpendSummary[] = [];
  for (const [stage, { input, output, runs }] of totals) {
    if (runs <= 0) continue;
    out.push({ stage, avgInputTokens: Math.round(input / runs), avgOutputTokens: Math.round(output / runs), runs });
  }
  return out.sort((a, b) => a.stage.localeCompare(b.stage));
}
