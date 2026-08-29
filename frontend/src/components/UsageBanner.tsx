import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api/client';

const DISMISS_KEY = 'agenticflow.usage-banner-dismissed';

/**
 * Tells the operator when their plan's 5-hour window has headroom that is about
 * to expire — the one moment when starting a loop is effectively free.
 *
 * Polled rather than subscribed: the SSE bus is keyed by projectId and this
 * concerns the whole server, the same reasoning UpdateBadge follows. Renders
 * nothing at all unless the server says the window qualifies, so it is silent on
 * an API-key server, on an SDK that renamed the experimental usage method, and
 * most of the time on a working one.
 */
export function UsageBanner() {
  const { data } = useQuery({
    queryKey: ['app-usage'],
    queryFn: api.getPlanUsage,
    refetchInterval: 60_000,
    refetchOnWindowFocus: true,
    retry: false,
  });

  // Read once at mount via a lazy initializer rather than an effect: this is
  // initial state, not a synchronisation with an external system.
  const [dismissed, setDismissed] = useState<string | null>(() => {
    try {
      return sessionStorage.getItem(DISMISS_KEY);
    } catch {
      // Private mode or blocked storage: never treat it as dismissed.
      return null;
    }
  });

  if (!data?.lowCostWindow || !data.fiveHour) return null;

  const { utilization, resetsAt, minutesToReset } = data.fiveHour;
  // Dismissal is scoped to this window, not forever — the next window is a new
  // opportunity and should say so.
  if (resetsAt && dismissed === resetsAt) return null;

  const mins = minutesToReset === null ? null : Math.max(1, Math.round(minutesToReset));
  const used = utilization === null ? null : Math.round(utilization);

  const dismiss = () => {
    if (!resetsAt) return;
    try {
      sessionStorage.setItem(DISMISS_KEY, resetsAt);
    } catch {
      // Nothing to do; the banner will simply reappear.
    }
    setDismissed(resetsAt);
  };

  return (
    <div className="usage-banner" role="status">
      <span className="usage-banner-dot" aria-hidden="true" />
      <span>
        <strong>Cheap window.</strong>{' '}
        {used !== null && <>Your 5-hour usage is {used}% used</>}
        {used !== null && mins !== null && ' and '}
        {mins !== null && <>resets in {mins} min</>}
        . Good time to start a loop.
      </span>
      <button type="button" className="usage-banner-dismiss" onClick={dismiss} aria-label="Dismiss">
        ✕
      </button>
    </div>
  );
}
