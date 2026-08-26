import fs from 'node:fs/promises';
import type { Stage } from '../orchestrator/stateMachine.js';
import * as paths from '../projects/paths.js';

export interface SpendRecord {
  costUsd: number;
  runs: number;
  updatedAt: string;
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
): Promise<SpendRecord> {
  const ledger = await readLedger(projectId);
  const existing = ledger[key(loopId, stage)];
  const updated: SpendRecord = {
    costUsd: (existing?.costUsd ?? 0) + costUsd,
    runs: (existing?.runs ?? 0) + 1,
    updatedAt: new Date().toISOString(),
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
  return ledger[key(loopId, stage)] ?? { costUsd: 0, runs: 0, updatedAt: new Date(0).toISOString() };
}

export async function readSpendLedger(projectId: string): Promise<SpendLedger> {
  return readLedger(projectId);
}
