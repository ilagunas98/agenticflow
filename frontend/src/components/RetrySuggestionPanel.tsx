import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type RetryScheduleSuggestion } from '../api/client';

function formatWindow(window: RetryScheduleSuggestion['window']): string {
  return window === 'five_hour' ? '5-hour' : '7-day';
}

function describeTrigger(trigger: RetryScheduleSuggestion['trigger']): string {
  if (trigger.type === 'at') return `at ${new Date(trigger.runAt).toLocaleString()}`;
  if (trigger.type === 'next_5h_reset') return 'at the next 5-hour usage reset';
  return 'at the next weekly usage reset';
}

/**
 * A reactive, consent-gated suggestion (backend's
 * `orchestrator/scheduler.ts`'s `maybeSuggestScheduledRetry`) offered after a
 * stage fails without reaching its submission tool while plan usage was
 * high — plausibly rate-limit caused. Renders nothing when there is no
 * pending suggestion (`GET /:id/schedule`'s `suggestion` field is absent).
 *
 * Modeled on `RetentionPanel`'s preview+confirm shape, but stronger: accepting
 * this defers real, unattended, unsupervised spend (a scheduled retry that
 * fires later with nobody watching it run), so — unlike `RetentionPanel`'s
 * plain two-click confirm — the confirm button stays disabled until the
 * operator explicitly checks a risk-acknowledgement box. Mounted on
 * `ProjectDetailPage` near the existing failed-stage Resume control.
 */
export function RetrySuggestionPanel({ projectId }: { projectId: string }) {
  const queryClient = useQueryClient();
  const [acknowledged, setAcknowledged] = useState(false);

  const scheduleQuery = useQuery({
    queryKey: ['schedule', projectId],
    queryFn: () => api.getSchedule(projectId),
  });

  const invalidate = () => {
    setAcknowledged(false);
    void queryClient.invalidateQueries({ queryKey: ['schedule', projectId] });
    void queryClient.invalidateQueries({ queryKey: ['state', projectId] });
  };

  const accept = useMutation({
    mutationFn: () => api.acceptRetrySuggestion(projectId),
    onSuccess: invalidate,
  });

  const dismiss = useMutation({
    mutationFn: () => api.dismissRetrySuggestion(projectId),
    onSuccess: invalidate,
  });

  const suggestion = scheduleQuery.data?.suggestion;
  if (!suggestion) return null;

  return (
    <div className="section">
      <div className="section-title">Retry suggestion</div>
      <div className="card stack" style={{ borderColor: 'var(--border-accent)' }}>
        <p style={{ margin: 0, fontSize: '0.88rem' }}>
          <strong>{suggestion.stage}</strong> in {suggestion.loopId} failed without submitting, and plan usage was
          high at the time — the {formatWindow(suggestion.window)} window was at {suggestion.utilizationPct}%
          {suggestion.resetsAt ? `, resetting around ${new Date(suggestion.resetsAt).toLocaleString()}` : ''}.
        </p>
        <p className="field-hint" style={{ margin: 0 }}>{suggestion.reason}</p>
        <p className="muted" style={{ margin: 0, fontSize: '0.8rem' }}>
          Accepting schedules an automatic retry {describeTrigger(suggestion.trigger)}, resuming the failed session
          with nobody watching it run.
        </p>
        <label className="checkbox-pill" style={{ alignSelf: 'flex-start' }}>
          <input type="checkbox" checked={acknowledged} onChange={(e) => setAcknowledged(e.target.checked)} />
          I understand this will run unattended and spend without me watching it
        </label>
        <div className="row">
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={!acknowledged || accept.isPending || dismiss.isPending}
            onClick={() => accept.mutate()}
          >
            {accept.isPending ? 'Scheduling…' : 'Schedule retry'}
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={accept.isPending || dismiss.isPending}
            onClick={() => dismiss.mutate()}
          >
            {dismiss.isPending ? 'Dismissing…' : 'Dismiss'}
          </button>
        </div>
        {accept.isError && <p className="callout-error">{(accept.error as Error).message}</p>}
        {dismiss.isError && <p className="callout-error">{(dismiss.error as Error).message}</p>}
      </div>
    </div>
  );
}
