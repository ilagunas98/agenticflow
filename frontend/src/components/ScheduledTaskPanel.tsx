import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import { describeTrigger } from '../lib/scheduleFormat';
import { useLoopTitles } from '../lib/useLoopTitles';

/**
 * The currently pending scheduled task for this project (`GET /:id/schedule`'s
 * `task` field), if any — the standalone "schedule the currently
 * pending/failed/rejected stage" affordance created via `api.createSchedule`
 * (from `UsageWarningBanner`'s "Schedule for next reset" button on
 * `ProjectDetailPage`, which has no inline `schedule` field of its own).
 * Renders nothing when there is no pending task. Modeled on
 * `RetrySuggestionPanel`'s structure and shares its `['schedule', projectId]`
 * query, but cancelling here is a plain one-click action — unlike accepting a
 * retry suggestion, cancelling only removes a deferred start and spends
 * nothing, so it needs no risk-acknowledgement checkbox.
 */
export function ScheduledTaskPanel({ projectId }: { projectId: string }) {
  const queryClient = useQueryClient();

  const scheduleQuery = useQuery({
    queryKey: ['schedule', projectId],
    queryFn: () => api.getSchedule(projectId),
  });

  const cancel = useMutation({
    mutationFn: () => api.cancelSchedule(projectId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['schedule', projectId] });
      void queryClient.invalidateQueries({ queryKey: ['state', projectId] });
    },
  });

  const task = scheduleQuery.data?.task;
  const titles = useLoopTitles(projectId, task ? [task.loopId] : []);
  if (!task) return null;
  const title = titles[task.loopId];

  return (
    <div className="section">
      <div className="section-title">Scheduled task</div>
      <div className="card stack" style={{ borderColor: 'var(--border-accent)' }}>
        <p style={{ margin: 0, fontSize: '0.88rem' }}>
          <strong>{task.stage}</strong> in {task.loopId}
          {title ? <span className="muted"> ({title})</span> : null} is scheduled to start{' '}
          {describeTrigger(task.trigger)}.
        </p>
        <div className="row">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={cancel.isPending}
            onClick={() => cancel.mutate()}
          >
            {cancel.isPending ? 'Cancelling…' : 'Cancel'}
          </button>
        </div>
        {cancel.isError && <p className="callout-error">{(cancel.error as Error).message}</p>}
      </div>
    </div>
  );
}
