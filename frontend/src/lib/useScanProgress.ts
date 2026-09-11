import { useCallback, useEffect, useRef, useState } from 'react';
import type { PipelineEvent, PipelineEventType } from '../api/useProjectEvents';

/** Backstop for a dropped SSE stream — NOT the normal completion path,
 *  which is the `*_ready` event. Without it a stream that dies mid-scan would
 *  leave the "running" banner up forever, which is strictly worse than the
 *  blind 4s timer this replaced. Deliberately generous: a full-repo Bug Hunt
 *  legitimately takes minutes, so this must never fire on a healthy run. */
export const SCAN_FALLBACK_MS = 10 * 60_000;

/**
 * The completion state machine for one background scan, shared by the Bug Hunt
 * and the commit-delta suggestion scan so the two can't drift.
 *
 * Both mutations resolve on the route's 202 — after one HTTP round trip, not
 * after the scan — so `mutation.isPending` says nothing about whether the scan
 * is still running. The SSE `*_ready` event is the only honest completion
 * signal; this hook owns nothing but the local banner state, since cache
 * invalidation is handled centrally in `useProjectEvents`.
 */
export function useScanProgress<T>(
  events: PipelineEvent[],
  eventType: PipelineEventType,
  onFallbackExpiry: () => void,
): { running: boolean; outcome: T | undefined; start: () => void; abandon: () => void } {
  const [running, setRunning] = useState(false);
  const [outcome, setOutcome] = useState<T | undefined>(undefined);
  // `ts` of the last event of this type already consumed. This guard is
  // mandatory: `events` is a NEW array on every event and `text`/`tool_use`
  // churn constantly during a running stage, so without it the effect below
  // would call setState on every unrelated event and loop.
  const lastEventTs = useRef<string | null>(null);
  const fallbackTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Kept in a ref so an inline arrow from the caller doesn't re-arm anything.
  const onExpiry = useRef(onFallbackExpiry);
  useEffect(() => {
    onExpiry.current = onFallbackExpiry;
  });

  const clearFallback = useCallback(() => {
    if (fallbackTimer.current !== null) {
      clearTimeout(fallbackTimer.current);
      fallbackTimer.current = null;
    }
  }, []);

  /** The route accepted the run (202) — show "running" and arm the backstop. */
  const start = useCallback(() => {
    setOutcome(undefined);
    setRunning(true);
    clearFallback();
    fallbackTimer.current = setTimeout(() => {
      fallbackTimer.current = null;
      setRunning(false);
      onExpiry.current();
    }, SCAN_FALLBACK_MS);
  }, [clearFallback]);

  /** The run never started (409/503, or a 200 "nothing to scan") — no event
   *  is coming, so drop straight back to idle. */
  const abandon = useCallback(() => {
    clearFallback();
    setRunning(false);
  }, [clearFallback]);

  useEffect(() => {
    const latest = [...events].reverse().find((e) => e.type === eventType);
    if (!latest || latest.ts === lastEventTs.current) return;
    lastEventTs.current = latest.ts;
    clearFallback();
    setRunning(false);
    setOutcome(latest.data as T);
  }, [events, eventType, clearFallback]);

  // Unmount: a pending backstop must not outlive the page.
  useEffect(() => clearFallback, [clearFallback]);

  return { running, outcome, start, abandon };
}
