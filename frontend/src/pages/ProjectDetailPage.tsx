import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type Stage } from '../api/client';
import { useProjectEvents } from '../api/useProjectEvents';
import { StageTimeline } from '../components/StageTimeline';
import { StatusBadge } from '../components/StatusBadge';
import { LiveOutputStream } from '../components/LiveOutputStream';

const CLAUDE_STAGES: Stage[] = ['PLANNING', 'AGENT_DESIGN', 'IMPLEMENTATION', 'BUGFIX'];
const STARTABLE_STATUSES = new Set(['pending', 'rejected', 'failed_interrupted']);

const REVIEW_LABELS: Partial<Record<Stage, string>> = {
  PLAN_REVIEW: 'Review plan',
  AGENT_DESIGN_REVIEW: 'Review agent team',
  IMPLEMENTATION_REVIEW: 'Review implementation',
};

function titleCase(stage: string): string {
  return stage
    .toLowerCase()
    .split('_')
    .map((w) => w[0]!.toUpperCase() + w.slice(1))
    .join(' ');
}

function StartLoopForm({ projectId }: { projectId: string }) {
  const queryClient = useQueryClient();
  const [title, setTitle] = useState('');
  const [ideaMarkdown, setIdeaMarkdown] = useState('');

  const startLoop = useMutation({
    mutationFn: () => api.startLoop(projectId, { title, ideaMarkdown }),
    onSuccess: () => {
      setTitle('');
      setIdeaMarkdown('');
      void queryClient.invalidateQueries({ queryKey: ['state', projectId] });
      void queryClient.invalidateQueries({ queryKey: ['projects'] });
    },
  });

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        startLoop.mutate();
      }}
      className="card stack"
    >
      <h3>Start a new loop</h3>
      <p className="field-hint">
        A full ideation inbox (suggestions from the repo watcher, promotable entries) is a later build phase — for
        now, describe today&apos;s idea directly.
      </p>
      <label className="field">
        <span className="field-label">Title</span>
        <input required value={title} onChange={(e) => setTitle(e.target.value)} />
      </label>
      <label className="field">
        <span className="field-label">Idea</span>
        <textarea required value={ideaMarkdown} onChange={(e) => setIdeaMarkdown(e.target.value)} rows={4} />
      </label>
      <button type="submit" className="btn btn-primary" disabled={startLoop.isPending} style={{ alignSelf: 'flex-start' }}>
        {startLoop.isPending ? 'Starting…' : 'Start loop'}
      </button>
      {startLoop.isError && <p className="callout-error">{(startLoop.error as Error).message}</p>}
    </form>
  );
}

export function ProjectDetailPage() {
  const { id } = useParams<{ id: string }>();
  const queryClient = useQueryClient();
  const projectId = id!;

  const projectQuery = useQuery({ queryKey: ['project', projectId], queryFn: () => api.getProject(projectId) });
  const stateQuery = useQuery({
    queryKey: ['state', projectId],
    queryFn: () => api.getState(projectId),
    refetchInterval: 5000,
  });
  const { events, connected } = useProjectEvents(projectId);

  const startStage = useMutation({
    mutationFn: () => api.startStage(projectId),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['state', projectId] }),
  });

  if (projectQuery.isLoading || stateQuery.isLoading) {
    return (
      <div className="stack">
        <div className="skeleton loading-line" style={{ width: '30%', height: '2rem' }} />
        <div className="skeleton loading-line" style={{ width: '60%' }} />
      </div>
    );
  }
  if (projectQuery.isError) return <p className="callout-error">{(projectQuery.error as Error).message}</p>;

  const project = projectQuery.data!;
  const state = stateQuery.data?.state;
  const history = stateQuery.data?.history ?? [];

  const canStartStage =
    state && CLAUDE_STAGES.includes(state.currentStage) && STARTABLE_STATUSES.has(state.currentStatus);
  const needsReview = state?.currentStatus === 'awaiting_review';
  const needsNewLoop = !state || (state.currentStage === 'IDEATION' && state.currentStatus === 'pending');

  return (
    <div>
      <Link to="/" className="back-link">
        &larr; All projects
      </Link>

      <div className="page-header">
        <div>
          <h1>{project.name}</h1>
          <p style={{ marginTop: 4 }}>{project.description}</p>
          {project.techStack && <p className="muted" style={{ marginTop: 2 }}>Tech stack: {project.techStack}</p>}
        </div>
        {state && (
          <div style={{ textAlign: 'right' }}>
            <div className="mono muted" style={{ marginBottom: 6 }}>
              loop {state.currentLoopId}
            </div>
            <StatusBadge status={state.currentStatus} />
          </div>
        )}
      </div>

      {state && (
        <div className="card" style={{ marginBottom: 'var(--space-5)' }}>
          <StageTimeline currentStage={state.currentStage} currentStatus={state.currentStatus} />
        </div>
      )}

      <div className="row" style={{ marginBottom: 'var(--space-5)' }}>
        {canStartStage && (
          <button type="button" className="btn btn-primary" onClick={() => startStage.mutate()} disabled={startStage.isPending}>
            {startStage.isPending ? 'Starting…' : `Start ${titleCase(state!.currentStage)}`}
          </button>
        )}
        {needsReview && (
          <Link to={`/projects/${projectId}/review`} className="btn btn-primary">
            {REVIEW_LABELS[state!.currentStage] ?? 'Review'} →
          </Link>
        )}
        <Link to={`/projects/${projectId}/knowledge`} className="btn btn-ghost">
          Knowledge base
        </Link>
      </div>
      {startStage.isError && <p className="callout-error">{(startStage.error as Error).message}</p>}

      {needsNewLoop && (
        <div className="section">
          <StartLoopForm projectId={projectId} />
        </div>
      )}

      <div className="section">
        <LiveOutputStream events={events} connected={connected} />
      </div>

      <div className="section">
        <div className="section-title">Loop history</div>
        {history.length === 0 && <p className="muted">No history yet.</p>}
        <div className="stack" style={{ gap: 0 }}>
          {[...history].reverse().map((h, i) => (
            <div
              key={i}
              style={{
                padding: '0.6rem 0',
                borderBottom: i < history.length - 1 ? '1px solid var(--border)' : 'none',
                fontSize: '0.85rem',
              }}
            >
              <div className="row" style={{ gap: 8 }}>
                <span className="muted mono" style={{ fontSize: '0.75rem' }}>
                  {new Date(h.ts).toLocaleString()}
                </span>
                <span className="subtle">
                  {h.loopId}: {h.fromStage ?? '—'} → <strong style={{ color: 'var(--text-primary)' }}>{h.toStage}</strong>
                </span>
                <StatusBadge status={h.status} />
                <span className="muted">by {h.actor}</span>
              </div>
              {h.note && <div className="muted" style={{ marginTop: 2 }}>{h.note}</div>}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
