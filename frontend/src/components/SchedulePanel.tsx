import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type ScheduleInfo, type ScheduleRunLog, type ScheduleTrigger, type Stage } from '../api/client';
import { useLoopTitles } from '../lib/useLoopTitles';

function humanizeStage(stage: Stage): string {
  return stage
    .toLowerCase()
    .split('_')
    .map((w) => w[0]!.toUpperCase() + w.slice(1))
    .join(' ');
}

function describeTrigger(trigger: ScheduleTrigger): string {
  switch (trigger.type) {
    case 'next_5h_reset':
      return 'at the next 5-hour usage reset';
    case 'next_weekly_reset':
      return 'at the next weekly usage reset';
    case 'at':
      return `at ${new Date(trigger.runAt).toLocaleString()}`;
  }
}

/** "in about 40 minutes" / "overdue" — coarse on purpose; the tick is only every pollIntervalMs. */
function untilText(iso: string): string {
  const deltaMs = new Date(iso).getTime() - Date.now();
  if (Number.isNaN(deltaMs)) return '';
  if (deltaMs <= 0) return 'due now';
  const minutes = Math.round(deltaMs / 60000);
  if (minutes < 60) return `in about ${minutes} min`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `in about ${hours}h`;
  return `in about ${Math.round(hours / 24)}d`;
}

function timeAgo(iso: string): string {
  const seconds = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (seconds < 60) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function truncate(text: string, max = 60): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * One project's Task Scheduler state: the single pending task (there is at most
 * one — creating another silently replaces it), the last fire attempt, and any
 * consent-gated retry suggestion.
 *
 * Shared by `ProjectDetailPage`'s dashboard section and the server-wide
 * `SchedulePage`, so the two can never drift out of agreement about what a
 * scheduled task looks like.
 *
 * `task`/`lastRun` (from `GET /:id/schedule`) are current state, not a log —
 * `schedule/last-run.json` is overwritten on every fire attempt, exactly like
 * `retention/log.json`. There is now also a bounded log: `GET /:id/schedule/history`
 * appends a `ScheduleRunLog` on every fire attempt (server-capped at 100), and
 * this panel shows the most recent 5 of them below "Last run" as "Recent runs".
 */
export function SchedulePanel({
  projectId,
  heading = 'Scheduled task',
  showSchedulerBanner = true,
}: {
  projectId: string;
  heading?: string;
  showSchedulerBanner?: boolean;
}) {
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);

  const scheduleQuery = useQuery({
    queryKey: ['schedule', projectId],
    queryFn: () => api.getSchedule(projectId),
  });

  const historyQuery = useQuery({
    queryKey: ['scheduleHistory', projectId],
    queryFn: () => api.getScheduleHistory(projectId, 5),
  });

  const cancel = useMutation({
    mutationFn: () => api.cancelSchedule(projectId),
    onSuccess: () => {
      setConfirming(false);
      void queryClient.invalidateQueries({ queryKey: ['schedule', projectId] });
    },
  });

  const info: ScheduleInfo | undefined = scheduleQuery.data;
  const task = info?.task;

  const loopIdsForTitles = [task?.loopId, info?.lastRun?.loopId].filter((id): id is string => Boolean(id));
  const titles = useLoopTitles(projectId, loopIdsForTitles);

  return (
    <div className="section">
      <div className="spread" style={{ marginBottom: 'var(--space-3)' }}>
        <div className="section-title" style={{ marginBottom: 0 }}>
          {heading}
        </div>
        <Link to="/help#scheduling" className="help-link muted" style={{ fontSize: '0.78rem' }}>
          How scheduling works →
        </Link>
      </div>

      {scheduleQuery.isLoading && <p className="muted">Loading…</p>}
      {scheduleQuery.isError && <p className="callout-error">Could not load the schedule.</p>}

      {info && (
        <>
          {/* A task listed while the ticker is off looks armed but will never
              fire. That is the single most misleading state this panel can be
              in, so it leads rather than sitting in a corner as a badge. */}
          {showSchedulerBanner && !info.enabled && (
            <p className="callout-warn" style={{ marginBottom: 'var(--space-3)' }}>
              The scheduler is turned off on this server (<span className="mono">SCHEDULER_ENABLED=false</span>).
              Tasks below are recorded but <strong>will not fire</strong> until it is switched back on.
            </p>
          )}

          {!task && <p className="muted">Nothing scheduled. The next stage starts as soon as you decide.</p>}

          {task && (
            <div className="stack" style={{ gap: 6 }}>
              <div>
                <strong>{humanizeStage(task.stage)}</strong>{' '}
                <span className="muted">will start {describeTrigger(task.trigger)}</span>
              </div>
              <div className="mono muted" style={{ fontSize: '0.78rem' }}>
                {task.loopId}
                {titles[task.loopId] ? ` (${titles[task.loopId]})` : ''} · queued {timeAgo(task.createdAt)}
                {task.resume ? ' · resumes the recorded session' : ''}
              </div>

              {/* dueAt is the answer: one fixed instant, resolved when the task
                  was created and never recomputed. "At the next weekly reset"
                  names a rule; this names the time, which is what someone
                  deciding whether to wait actually needs. */}
              {task.dueAt && (
                <div className="mono muted" style={{ fontSize: '0.78rem' }}>
                  Starts {new Date(task.dueAt).toLocaleString()} ({untilText(task.dueAt)})
                  {task.createdWhileConstrained ? ', or earlier if the usage window recovers first' : ''}.
                </div>
              )}
              {/* Only worth showing when it is not simply dueAt again — for a
                  reset trigger whose probe reading was unavailable at creation,
                  fallbackAt IS dueAt, and printing it twice reads as two
                  different deadlines. */}
              {task.fallbackAt && task.fallbackAt !== task.dueAt && (
                <div className="mono muted" style={{ fontSize: '0.78rem' }}>
                  Fires no later than {new Date(task.fallbackAt).toLocaleString()} ({untilText(task.fallbackAt)}),
                  even if the usage probe reports nothing.
                </div>
              )}
              {info.usageHint?.resetsAt && (
                <div className="mono muted" style={{ fontSize: '0.78rem' }}>
                  Usage window resets {new Date(info.usageHint.resetsAt).toLocaleString()} (
                  {untilText(info.usageHint.resetsAt)})
                  {info.usageHint.utilization !== null ? ` · now at ${Math.round(info.usageHint.utilization)}%` : ''}
                </div>
              )}

              {!confirming ? (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  style={{ alignSelf: 'flex-start' }}
                  onClick={() => setConfirming(true)}
                >
                  Cancel task
                </button>
              ) : (
                <div className="row">
                  <span className="muted" style={{ fontSize: '0.85rem' }}>
                    Cancel this task? The stage then waits for you to start it.
                  </span>
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    onClick={() => cancel.mutate()}
                    disabled={cancel.isPending}
                  >
                    {cancel.isPending ? 'Cancelling…' : 'Yes, cancel'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => setConfirming(false)}
                    disabled={cancel.isPending}
                  >
                    Keep it
                  </button>
                </div>
              )}
              {cancel.isError && (
                <p className="callout-error">{(cancel.error as Error).message}</p>
              )}
            </div>
          )}

          {info.lastRun && (
            <div style={{ marginTop: 'var(--space-3)' }}>
              <div className="field-label">Last run</div>
              <div className="mono muted" style={{ fontSize: '0.78rem' }}>
                {humanizeStage(info.lastRun.stage)} · {info.lastRun.loopId}
                {titles[info.lastRun.loopId] ? ` (${titles[info.lastRun.loopId]})` : ''} ·{' '}
                {info.lastRun.ok ? 'started ok' : 'failed'} · {timeAgo(info.lastRun.at)}
              </div>
              {info.lastRun.error && <p className="callout-error">{info.lastRun.error}</p>}
            </div>
          )}

          {(historyQuery.data?.entries?.length ?? 0) > 0 && (
            <div style={{ marginTop: 'var(--space-3)' }}>
              <div className="field-label">Recent runs</div>
              <div className="help-table-wrap">
                <table className="help-table">
                  <thead>
                    <tr>
                      <th>Trigger</th>
                      <th>Due reason</th>
                      <th>When</th>
                      <th>Outcome</th>
                    </tr>
                  </thead>
                  <tbody>
                    {historyQuery.data!.entries.map((entry: ScheduleRunLog) => (
                      <tr key={`${entry.taskId}-${entry.at}`}>
                        <td className="mono">{describeTrigger(entry.trigger)}</td>
                        <td className="muted">{entry.dueReason ?? '—'}</td>
                        <td className="mono muted">{timeAgo(entry.at)}</td>
                        <td className="mono" style={{ color: entry.ok ? 'var(--text-secondary)' : 'var(--diff-del)' }}>
                          {entry.ok ? '✓ ok' : `✗ ${truncate(entry.error ?? 'failed')}`}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {info.suggestion && (
            <p className="callout-info" style={{ marginTop: 'var(--space-3)' }}>
              A retry has been <em>suggested</em> for {humanizeStage(info.suggestion.stage)}{' '}
              {describeTrigger(info.suggestion.trigger)} — it is not scheduled until you accept it on the
              project dashboard.
            </p>
          )}
        </>
      )}
    </div>
  );
}
