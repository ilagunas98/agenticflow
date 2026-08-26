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
      style={{ border: '1px solid #ddd', borderRadius: 8, padding: '1rem', display: 'flex', flexDirection: 'column', gap: '0.6rem' }}
    >
      <h3 style={{ margin: 0 }}>Start a new loop</h3>
      <p style={{ margin: 0, fontSize: '0.85em', color: '#666' }}>
        A full ideation inbox (suggestions from the repo watcher, promotable entries) is a later build phase — for
        now, describe today's idea directly.
      </p>
      <label>
        Title
        <input required value={title} onChange={(e) => setTitle(e.target.value)} style={{ width: '100%' }} />
      </label>
      <label>
        Idea
        <textarea required value={ideaMarkdown} onChange={(e) => setIdeaMarkdown(e.target.value)} rows={4} style={{ width: '100%' }} />
      </label>
      <button type="submit" disabled={startLoop.isPending} style={{ alignSelf: 'flex-start' }}>
        {startLoop.isPending ? 'Starting…' : 'Start loop'}
      </button>
      {startLoop.isError && <p style={{ color: 'crimson' }}>{(startLoop.error as Error).message}</p>}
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

  if (projectQuery.isLoading || stateQuery.isLoading) return <p>Loading…</p>;
  if (projectQuery.isError) return <p style={{ color: 'crimson' }}>{(projectQuery.error as Error).message}</p>;

  const project = projectQuery.data!;
  const state = stateQuery.data?.state;
  const history = stateQuery.data?.history ?? [];

  const canStartStage =
    state && CLAUDE_STAGES.includes(state.currentStage) && STARTABLE_STATUSES.has(state.currentStatus);
  const needsReview = state?.currentStatus === 'awaiting_review';
  const needsNewLoop = !state || (state.currentStage === 'IDEATION' && state.currentStatus === 'pending');

  return (
    <div>
      <p>
        <Link to="/">&larr; All projects</Link>
      </p>
      <h1>{project.name}</h1>
      <p style={{ color: '#555' }}>{project.description}</p>
      {project.techStack && <p style={{ fontSize: '0.85em', color: '#888' }}>Tech stack: {project.techStack}</p>}

      {state && (
        <>
          <div style={{ margin: '1rem 0' }}>
            <StageTimeline currentStage={state.currentStage} currentStatus={state.currentStatus} />
          </div>
          <p>
            Loop <strong>{state.currentLoopId}</strong> · <StatusBadge status={state.currentStatus} />
          </p>
        </>
      )}

      <div style={{ display: 'flex', gap: '0.6rem', margin: '1rem 0', flexWrap: 'wrap' }}>
        {canStartStage && (
          <button type="button" onClick={() => startStage.mutate()} disabled={startStage.isPending}>
            {startStage.isPending ? 'Starting…' : `Start ${state!.currentStage}`}
          </button>
        )}
        {needsReview && (
          <Link to={`/projects/${projectId}/review`}>
            <button type="button">Review {state!.currentStage} →</button>
          </Link>
        )}
      </div>
      {startStage.isError && <p style={{ color: 'crimson' }}>{(startStage.error as Error).message}</p>}

      {needsNewLoop && <StartLoopForm projectId={projectId} />}

      <div style={{ marginTop: '1.5rem' }}>
        <LiveOutputStream events={events} connected={connected} />
      </div>

      <div style={{ marginTop: '1.5rem' }}>
        <h3>Loop history</h3>
        {history.length === 0 && <p style={{ color: '#888' }}>No history yet.</p>}
        <ul style={{ listStyle: 'none', padding: 0, fontSize: '0.85em' }}>
          {[...history].reverse().map((h, i) => (
            <li key={i} style={{ padding: '0.35rem 0', borderBottom: '1px solid #eee' }}>
              <span style={{ color: '#888' }}>{new Date(h.ts).toLocaleString()}</span> — {h.loopId}:{' '}
              {h.fromStage ?? '—'} → <strong>{h.toStage}</strong> (<StatusBadge status={h.status} />) by {h.actor}
              {h.note && <div style={{ color: '#666' }}>{h.note}</div>}
            </li>
          ))}
        </ul>
      </div>

      <p style={{ marginTop: '1.5rem' }}>
        <Link to={`/projects/${projectId}/knowledge`}>Knowledge base →</Link>
      </p>
    </div>
  );
}
