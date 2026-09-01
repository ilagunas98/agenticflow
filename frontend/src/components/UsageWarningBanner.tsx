import { useState } from 'react';
import type { HighUsageBreach, ScheduleTrigger } from '../api/client';

function formatWindow(window: HighUsageBreach['window']): string {
  return window === 'five_hour' ? '5-hour' : '7-day';
}

/**
 * Renders a `PipelineApiError`'s breach details (which usage window breached,
 * by how much, and when it resets) plus a "Proceed anyway" affordance that
 * resubmits the same call with `acknowledgeRisks: true` — the surfaced form of
 * the 409 `high_usage_warning` the three usage-gated routes can send (`POST
 * /:id/loops`, `/:id/stage/start`, `/:id/stage/review`). Shared by
 * `ProjectDetailPage`, `ReviewPage` and `SubmitFeaturePage` rather than a
 * generic modal system, since all three need exactly this: show the breach,
 * offer to proceed or back off.
 *
 * Same required-checkbox pattern as `RetrySuggestionPanel` (both defer/spend
 * unattended Claude work at high usage): "Proceed anyway" stays disabled
 * until the operator explicitly checks the risk-acknowledgement box, rather
 * than being a single accidental click away.
 *
 * `onSchedule` (optional) surfaces the third option the 409's own message
 * names — deferring instead of proceeding. It receives the trigger matching
 * whichever window actually breached. It is deliberately NOT gated on the
 * acknowledgement checkbox: that box exists to slow down spending now, and
 * scheduling is the cautious branch, not the risky one.
 */
export function UsageWarningBanner({
  message,
  breaches,
  onProceed,
  onSchedule,
  onCancel,
  pending,
  schedulePending,
}: {
  message: string;
  breaches: HighUsageBreach[];
  onProceed: () => void;
  onSchedule?: (trigger: ScheduleTrigger) => void;
  onCancel?: () => void;
  pending?: boolean;
  schedulePending?: boolean;
}) {
  const [acknowledged, setAcknowledged] = useState(false);

  const scheduleTrigger: ScheduleTrigger = breaches.some((b) => b.window === 'five_hour')
    ? { type: 'next_5h_reset' }
    : { type: 'next_weekly_reset' };

  return (
    <div className="callout-warn stack" style={{ gap: 8 }}>
      <p style={{ margin: 0 }}>{message}</p>
      {breaches.length > 0 && (
        <ul style={{ margin: 0, paddingLeft: '1.2em' }}>
          {breaches.map((b) => (
            <li key={b.window} className="mono" style={{ fontSize: '0.8rem' }}>
              {formatWindow(b.window)} window at {b.utilizationPct}%
              {b.resetsAt ? ` · resets ${new Date(b.resetsAt).toLocaleString()}` : ''}
            </li>
          ))}
        </ul>
      )}
      <label className="checkbox-pill" style={{ alignSelf: 'flex-start' }}>
        <input type="checkbox" checked={acknowledged} onChange={(e) => setAcknowledged(e.target.checked)} />
        I understand this proceeds without waiting for usage to drop
      </label>
      <div className="row">
        <button
          type="button"
          className="btn btn-danger btn-sm"
          onClick={onProceed}
          disabled={pending || !acknowledged}
        >
          {pending ? 'Proceeding…' : 'Proceed anyway'}
        </button>
        {onSchedule && (
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => onSchedule(scheduleTrigger)}
            disabled={schedulePending}
          >
            {schedulePending ? 'Scheduling…' : 'Schedule for next reset'}
          </button>
        )}
        {onCancel && (
          <button type="button" className="btn btn-ghost btn-sm" onClick={onCancel} disabled={pending}>
            Cancel
          </button>
        )}
      </div>
    </div>
  );
}
