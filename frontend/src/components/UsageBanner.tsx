import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api/client';
import { Meter } from './charts/Meter';

const DISMISS_KEY = 'agenticflow.usage-banner-dismissed';

/** "4h 57m", "12m" — how long the window has left. */
function formatMinutes(minutes: number): string {
  const m = Math.max(1, Math.round(minutes));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rest = m % 60;
  return rest === 0 ? `${h}h` : `${h}h ${rest}m`;
}

/** The 7-day window reports only an absolute reset time, so date-stamp that one. */
function formatResetDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

/**
 * One rate-limit window: a labelled bar, the percentage, and when it resets.
 *
 * The bar is the same `Meter` the stage budgets used to drive — utilization
 * against a ceiling is exactly the shape it was written for, and its amber/red
 * thresholds carry the right meaning here too: the only reason to look is to
 * find out whether the limit is about to stop you.
 */
function WindowMeter({
  label,
  title,
  utilization,
  caption,
}: {
  label: string;
  title: string;
  utilization: number | null;
  caption: string | null;
}) {
  if (utilization === null) return null;
  const pct = Math.round(utilization);
  return (
    <div className="usage-window" title={title}>
      <span className="usage-window-label">{label}</span>
      <Meter value={pct} max={100} label={title} height={5} />
      <span className="usage-window-pct">{pct}%</span>
      <span className="usage-window-reset">{caption ?? ''}</span>
    </div>
  );
}

/**
 * Persistent read-out of the plan's rate-limit windows, plus a "cheap window"
 * nudge when the 5-hour window has headroom that is about to expire.
 *
 * Always on when the server has data — with no spend caps anywhere in the
 * pipeline, plan utilization is the standing signal for whether starting a loop
 * is a good idea, and a meter that only appeared during a cheap window could not
 * serve that purpose. It still renders nothing at all when the server has
 * nothing to report, so an API-key server or an SDK that renamed the
 * experimental usage method stays silent rather than showing an empty gauge.
 *
 * Polled rather than subscribed: the SSE bus is keyed by projectId and this
 * concerns the whole server, the same reasoning UpdateBadge follows.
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

  if (!data?.available || !data.fiveHour) return null;

  const { utilization, resetsAt, minutesToReset } = data.fiveHour;
  const mins = minutesToReset === null ? null : formatMinutes(minutesToReset);

  // The nudge is dismissible for the current window only — the next window is a
  // new opportunity and should say so. Dismissing silences the nudge, never the
  // meters, which are the part worth keeping on screen.
  const cheap = data.lowCostWindow && !(resetsAt && dismissed === resetsAt);

  const dismiss = () => {
    if (!resetsAt) return;
    try {
      sessionStorage.setItem(DISMISS_KEY, resetsAt);
    } catch {
      // Nothing to do; the nudge will simply reappear.
    }
    setDismissed(resetsAt);
  };

  return (
    <div className={`usage-banner${cheap ? ' usage-banner-cheap' : ''}`} role="status">
      {cheap && <span className="usage-banner-dot" aria-hidden="true" />}
      <div className="usage-windows">
        <WindowMeter
          label="5h"
          title="5-hour rate-limit window"
          utilization={utilization}
          caption={mins && `resets in ${mins}`}
        />
        {data.sevenDay && (
          <WindowMeter
            label="7d"
            title="7-day rate-limit window"
            utilization={data.sevenDay.utilization}
            caption={data.sevenDay.resetsAt && `resets ${formatResetDate(data.sevenDay.resetsAt)}`}
          />
        )}
      </div>
      {cheap && (
        <span className="usage-banner-note">
          <strong>Cheap window.</strong> Good time to start a loop.
        </span>
      )}
      {cheap && (
        <button
          type="button"
          className="usage-banner-dismiss"
          onClick={dismiss}
          aria-label="Dismiss cheap-window nudge"
        >
          ✕
        </button>
      )}
    </div>
  );
}
