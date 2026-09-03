import { Link } from 'react-router-dom';
import { useQueries, useQuery } from '@tanstack/react-query';
import { api } from '../api/client';
import { SchedulePanel } from '../components/SchedulePanel';

/**
 * Server-wide view of the Task Scheduler: every project's pending task, its
 * last fire attempt, and any retry suggestion.
 *
 * Fans out client-side (`GET /api/projects`, then `GET /:id/schedule` per
 * project) rather than adding an aggregate backend route — the backend keeps at
 * most one task per project, so the list is exactly as long as the project
 * list, and one small request each is cheaper than a new interface to maintain.
 *
 * It **polls rather than subscribes**, for the same reason `UpdateBadge` does:
 * the SSE bus is keyed by `projectId`, and this page is not subscribed to every
 * project's stream. `useProjectEvents` still keeps the per-project views live.
 */
export function SchedulePage() {
  const projectsQuery = useQuery({
    queryKey: ['projects'],
    queryFn: api.listProjects,
    refetchInterval: 15_000,
  });
  const projects = projectsQuery.data ?? [];

  // Only to read `enabled`/`pollIntervalMs` once for the page-level banner —
  // they are server-wide, so any project's answer is the same answer.
  const firstId = projects[0]?.id;
  const schedulerQuery = useQuery({
    queryKey: ['schedule', firstId],
    queryFn: () => api.getSchedule(firstId!),
    enabled: Boolean(firstId),
  });

  const withTasks = useQueries({
    queries: projects.map((p) => ({
      queryKey: ['schedule', p.id],
      queryFn: () => api.getSchedule(p.id),
      refetchInterval: 30_000,
      refetchOnWindowFocus: true,
    })),
  });
  const scheduledCount = withTasks.filter((q) => q.data?.task).length;
  const schedulerOff = schedulerQuery.data && !schedulerQuery.data.enabled;

  return (
    <div className="page-narrow">
      <div className="spread" style={{ alignItems: 'baseline' }}>
        <h1>Scheduled tasks</h1>
        {schedulerQuery.data && (
          <span className="mono muted" style={{ fontSize: '0.78rem' }}>
            scheduler {schedulerQuery.data.enabled ? 'on' : 'off'} · polls every{' '}
            {Math.round(schedulerQuery.data.pollIntervalMs / 1000)}s
          </span>
        )}
      </div>

      <p className="muted">
        A scheduled task defers a stage's <strong>start</strong> — the review decision behind it was already
        applied when you made it. Each project holds at most one task; scheduling another replaces it.
      </p>
      {/* task.json/last-run.json above are still single-slot, current-state
          fields — but each panel below now also shows a short "Recent runs"
          history sourced from the backend's append-only schedule/runs.jsonl. */}
      <p className="muted" style={{ fontSize: '0.85rem' }}>
        The task and last-run fields are current state, not a log — but each panel below also lists the most recent
        runs; anything older isn't paginated into this view yet.
      </p>

      {schedulerOff && (
        <p className="callout-warn">
          The scheduler is turned off on this server (<span className="mono">SCHEDULER_ENABLED=false</span>). Existing
          tasks are kept but <strong>will not fire</strong>.
        </p>
      )}

      {projectsQuery.isLoading && <p className="muted">Loading projects…</p>}
      {projectsQuery.isError && <p className="callout-error">Could not load projects.</p>}
      {projectsQuery.isSuccess && projects.length === 0 && (
        <p className="muted">
          No projects yet. <Link to="/submit">Submit a feature</Link> to start one.
        </p>
      )}

      {projects.length > 0 && (
        <p className="muted" style={{ fontSize: '0.85rem' }}>
          {scheduledCount === 0
            ? 'Nothing scheduled across any project.'
            : `${scheduledCount} of ${projects.length} project${projects.length === 1 ? '' : 's'} has work queued.`}
        </p>
      )}

      {projects.map((p) => (
        <div className="card" key={p.id} style={{ marginTop: 'var(--space-4)' }}>
          <div className="spread" style={{ marginBottom: 'var(--space-2)' }}>
            <Link to={`/projects/${p.id}`} style={{ fontWeight: 600 }}>
              {p.name}
            </Link>
            <span className="mono muted" style={{ fontSize: '0.78rem' }}>
              {p.currentStage ?? '—'}
              {p.currentStatus ? ` · ${p.currentStatus}` : ''}
            </span>
          </div>
          {/* The page-level banner already says the scheduler is off; repeating
              it inside every project card would be noise. */}
          <SchedulePanel projectId={p.id} heading="Schedule" showSchedulerBanner={false} />
        </div>
      ))}
    </div>
  );
}
