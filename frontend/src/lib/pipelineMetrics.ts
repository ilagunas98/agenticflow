import type { HistoryEntry, SpendRecord, Stage, StageTokenEstimate } from '../api/client';

/**
 * Everything the dashboard shows that isn't already a field on the API response.
 *
 * All of it is derived from data `GET /:id/state` already returns — a fully
 * timestamped transition log and a spend ledger keyed by `"<loopId>:<STAGE>"` —
 * which the UI previously rendered as a flat list and a single-loop cost card.
 * No backend work, no new requests.
 *
 * Deliberately pure and React-free so it can be unit-tested without a DOM.
 */

export interface StageDuration {
  loopId: string;
  stage: Stage;
  /** null when the stage started and never reached a terminal transition. */
  ms: number | null;
}

export interface LoopStat {
  loopId: string;
  startedAt: string;
  endedAt: string;
  /** Wall-clock across the loop, including time parked at review gates. */
  elapsedMs: number;
  rejections: number;
  approvals: number;
  transitions: number;
}

export interface LoopSpend {
  loopId: string;
  costUsd: number;
  runs: number;
}

export interface TokenTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Every input token, cached or not — the denominator for a cache hit rate. */
  totalInput: number;
}

function byLoop(history: HistoryEntry[]): Map<string, HistoryEntry[]> {
  const groups = new Map<string, HistoryEntry[]>();
  for (const entry of history) {
    const list = groups.get(entry.loopId);
    if (list) list.push(entry);
    else groups.set(entry.loopId, [entry]);
  }
  for (const list of groups.values()) {
    list.sort((a, b) => new Date(a.ts).getTime() - new Date(b.ts).getTime());
  }
  return groups;
}

/**
 * How long each stage run actually took: from the transition that marked it
 * `running` to the next transition in the same loop.
 *
 * A stage that started and never finished yields `null`, not 0 — the boot
 * recovery path reclassifies an interrupted stage and leaves exactly this shape,
 * and rendering it as "0s" would be a lie rather than a gap.
 */
export function stageDurations(history: HistoryEntry[]): StageDuration[] {
  const out: StageDuration[] = [];
  for (const [loopId, entries] of byLoop(history)) {
    entries.forEach((entry, i) => {
      if (entry.status !== 'running') return;
      const next = entries[i + 1];
      out.push({
        loopId,
        stage: entry.toStage,
        ms: next ? new Date(next.ts).getTime() - new Date(entry.ts).getTime() : null,
      });
    });
  }
  return out;
}

export function loopStats(history: HistoryEntry[]): LoopStat[] {
  const out: LoopStat[] = [];
  for (const [loopId, entries] of byLoop(history)) {
    const first = entries[0];
    const last = entries[entries.length - 1];
    if (!first || !last) continue;
    out.push({
      loopId,
      startedAt: first.ts,
      endedAt: last.ts,
      elapsedMs: new Date(last.ts).getTime() - new Date(first.ts).getTime(),
      rejections: entries.filter((e) => e.status === 'rejected').length,
      approvals: entries.filter((e) => e.status === 'approved' || e.status === 'edited').length,
      transitions: entries.length,
    });
  }
  return out.sort((a, b) => a.loopId.localeCompare(b.loopId));
}

export function actorBreakdown(history: HistoryEntry[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const entry of history) {
    counts[entry.actor] = (counts[entry.actor] ?? 0) + 1;
  }
  return counts;
}

/**
 * Median time a review gate sat waiting for a person, in ms.
 *
 * Median rather than mean: one gate left overnight would otherwise swamp the
 * figure and make it useless for judging the usual case. `null` when no gate has
 * been decided yet.
 */
export function reviewTurnaround(history: HistoryEntry[]): number | null {
  const waits: number[] = [];
  for (const entries of byLoop(history).values()) {
    entries.forEach((entry, i) => {
      if (entry.status !== 'awaiting_review') return;
      const decision = entries[i + 1];
      if (decision) waits.push(new Date(decision.ts).getTime() - new Date(entry.ts).getTime());
    });
  }
  if (waits.length === 0) return null;
  waits.sort((a, b) => a - b);
  const mid = Math.floor(waits.length / 2);
  return waits.length % 2 === 0 ? ((waits[mid - 1] ?? 0) + (waits[mid] ?? 0)) / 2 : (waits[mid] ?? null);
}

/**
 * Cost per loop. The spend card only ever showed the *current* loop and threw
 * every earlier one away, so the trend was already on disk and simply unread.
 */
export function spendByLoop(spend: Record<string, SpendRecord>): LoopSpend[] {
  const totals = new Map<string, LoopSpend>();
  for (const [key, record] of Object.entries(spend)) {
    const loopId = key.split(':')[0];
    if (!loopId) continue;
    const existing = totals.get(loopId) ?? { loopId, costUsd: 0, runs: 0 };
    existing.costUsd += record.costUsd;
    existing.runs += record.runs;
    totals.set(loopId, existing);
  }
  return [...totals.values()].sort((a, b) => a.loopId.localeCompare(b.loopId));
}

export function spendForLoop(
  spend: Record<string, SpendRecord>,
  loopId: string,
): Array<{ stage: Stage; record: SpendRecord }> {
  return Object.entries(spend)
    .filter(([key]) => key.startsWith(`${loopId}:`))
    .map(([key, record]) => ({ stage: key.slice(loopId.length + 1) as Stage, record }));
}

/**
 * Token estimates for a single loop, keyed by stage. Mirrors `spendForLoop`
 * exactly — same `"<loopId>:<STAGE>"` key convention, same prefix filter — but
 * returns a map rather than a list since callers look estimates up by stage
 * rather than iterating every one at once.
 */
export function estimatesForLoop(
  estimates: Record<string, StageTokenEstimate>,
  loopId: string,
): Record<string, StageTokenEstimate> {
  const out: Record<string, StageTokenEstimate> = {};
  for (const [key, estimate] of Object.entries(estimates)) {
    if (!key.startsWith(`${loopId}:`)) continue;
    const stage = key.slice(loopId.length + 1);
    out[stage] = estimate;
  }
  return out;
}

/**
 * Token totals, or `null` when the record carries no token fields at all.
 *
 * Not `?? 0` — ledgers written before token accounting existed have none of
 * these fields, and coercing them to zero renders a confident row of noughts for
 * a project whose real usage is simply unknown.
 */
export function tokenTotals(record: SpendRecord): TokenTotals | null {
  const { inputTokens, outputTokens, cacheReadInputTokens, cacheCreationInputTokens } = record;
  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    cacheReadInputTokens === undefined &&
    cacheCreationInputTokens === undefined
  ) {
    return null;
  }
  const input = inputTokens ?? 0;
  const cacheRead = cacheReadInputTokens ?? 0;
  const cacheWrite = cacheCreationInputTokens ?? 0;
  return { input, output: outputTokens ?? 0, cacheRead, cacheWrite, totalInput: input + cacheRead + cacheWrite };
}

/** Sums token totals across records, or `null` if not one record has them. */
export function sumTokenTotals(records: SpendRecord[]): TokenTotals | null {
  const totals = records.map(tokenTotals).filter((t): t is TokenTotals => t !== null);
  if (totals.length === 0) return null;
  return totals.reduce((acc, t) => ({
    input: acc.input + t.input,
    output: acc.output + t.output,
    cacheRead: acc.cacheRead + t.cacheRead,
    cacheWrite: acc.cacheWrite + t.cacheWrite,
    totalInput: acc.totalInput + t.totalInput,
  }));
}

// --- formatting -------------------------------------------------------------

/** Compact duration: "4m 12s", "1h 3m", "—" for unknown. */
export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return '—';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(n);
}

/** "3d ago", "just now". */
export function formatRelative(iso: string | undefined): string {
  if (!iso) return '—';
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms)) return '—';
  if (ms < 60_000) return 'just now';
  const m = Math.floor(ms / 60_000);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  return d < 30 ? `${d}d ago` : `${Math.floor(d / 30)}mo ago`;
}
