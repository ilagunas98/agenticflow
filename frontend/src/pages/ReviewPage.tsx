import { useState } from 'react';
import { Link, Navigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, STAGES, type Stage } from '../api/client';
import { MarkdownViewer } from '../components/MarkdownViewer';
import { DiffViewer } from '../components/DiffViewer';
import { AgentTeamEditor } from '../components/AgentTeamEditor';

const REWIND_SOURCE: Partial<Record<Stage, Stage>> = {
  PLAN_REVIEW: 'PLANNING',
  AGENT_DESIGN_REVIEW: 'AGENT_DESIGN',
  IMPLEMENTATION_REVIEW: 'IMPLEMENTATION',
};

function rewindOptions(gate: Stage): Stage[] {
  const source = REWIND_SOURCE[gate];
  if (!source) return [];
  const sourceIndex = STAGES.indexOf(source);
  return STAGES.slice(0, sourceIndex).filter((s) => ['PLANNING', 'AGENT_DESIGN', 'IMPLEMENTATION', 'BUGFIX'].includes(s));
}

function ReviewActions({
  projectId,
  gate,
  canEditContent,
  editedContent,
}: {
  projectId: string;
  gate: Stage;
  canEditContent: boolean;
  editedContent?: string;
}) {
  const queryClient = useQueryClient();
  const [notes, setNotes] = useState('');
  const [rewindTo, setRewindTo] = useState<Stage | ''>('');
  const options = rewindOptions(gate);

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['state', projectId] });
    void queryClient.invalidateQueries({ queryKey: ['projects'] });
  };

  const approve = useMutation({
    mutationFn: () =>
      canEditContent && editedContent !== undefined
        ? api.review(projectId, { status: 'edited', editedContent })
        : api.review(projectId, { status: 'approved' }),
    onSuccess: invalidate,
  });

  const reject = useMutation({
    mutationFn: () =>
      api.review(projectId, { status: 'rejected', notes: notes || undefined, rewindTo: rewindTo || undefined }),
    onSuccess: invalidate,
  });

  return (
    <div style={{ border: '1px solid #ddd', borderRadius: 8, padding: '1rem', marginTop: '1.5rem' }}>
      <div style={{ display: 'flex', gap: '0.6rem' }}>
        <button type="button" onClick={() => approve.mutate()} disabled={approve.isPending || reject.isPending}>
          {canEditContent && editedContent !== undefined ? 'Save edits & approve' : 'Approve'}
        </button>
      </div>

      <div style={{ marginTop: '0.9rem' }}>
        <label>
          Rejection notes (fed back to Claude if you reject)
          <textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} style={{ width: '100%' }} />
        </label>
        {options.length > 0 && (
          <label style={{ display: 'block', marginTop: '0.4rem' }}>
            Rewind to (optional — default redoes just this stage)
            <select value={rewindTo} onChange={(e) => setRewindTo(e.target.value as Stage | '')} style={{ display: 'block' }}>
              <option value="">(redo {REWIND_SOURCE[gate]} only)</option>
              {options.map((s) => (
                <option key={s} value={s}>
                  Rewind to {s}
                </option>
              ))}
            </select>
          </label>
        )}
        <button type="button" onClick={() => reject.mutate()} disabled={approve.isPending || reject.isPending} style={{ marginTop: '0.5rem' }}>
          Reject
        </button>
      </div>

      {(approve.isError || reject.isError) && (
        <p style={{ color: 'crimson' }}>{((approve.error ?? reject.error) as Error).message}</p>
      )}
    </div>
  );
}

function PlanReview({ projectId, loopId }: { projectId: string; loopId: string }) {
  const planQuery = useQuery({ queryKey: ['plan', projectId, loopId], queryFn: () => api.getPlan(projectId, loopId) });
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');

  if (planQuery.isLoading) return <p>Loading plan…</p>;
  if (planQuery.isError || !planQuery.data) return <p style={{ color: 'crimson' }}>Could not load the plan.</p>;

  const { frontmatter, markdown } = planQuery.data;

  return (
    <div>
      <h2>Review the plan</h2>
      {typeof frontmatter.summary === 'string' && <p style={{ fontStyle: 'italic' }}>{frontmatter.summary}</p>}
      {Array.isArray(frontmatter.risks) && frontmatter.risks.length > 0 && (
        <>
          <strong>Risks:</strong>
          <ul>{frontmatter.risks.map((r, i) => <li key={i}>{String(r)}</li>)}</ul>
        </>
      )}
      {Array.isArray(frontmatter.openQuestions) && frontmatter.openQuestions.length > 0 && (
        <>
          <strong>Open questions:</strong>
          <ul>{frontmatter.openQuestions.map((q, i) => <li key={i}>{String(q)}</li>)}</ul>
        </>
      )}

      {!editing ? (
        <>
          <div style={{ border: '1px solid #eee', borderRadius: 8, padding: '1rem' }}>
            <MarkdownViewer markdown={markdown} />
          </div>
          <button
            type="button"
            onClick={() => {
              setDraft(markdown);
              setEditing(true);
            }}
            style={{ marginTop: '0.5rem' }}
          >
            Edit plan text
          </button>
        </>
      ) : (
        <>
          <textarea value={draft} onChange={(e) => setDraft(e.target.value)} rows={16} style={{ width: '100%', fontFamily: 'monospace' }} />
          <button type="button" onClick={() => setEditing(false)} style={{ marginTop: '0.5rem' }}>
            Done editing
          </button>
        </>
      )}

      <ReviewActions projectId={projectId} gate="PLAN_REVIEW" canEditContent={editing} editedContent={editing ? draft : undefined} />
    </div>
  );
}

function AgentDesignReview({ projectId, loopId }: { projectId: string; loopId: string }) {
  const teamQuery = useQuery({ queryKey: ['agent-team', projectId, loopId], queryFn: () => api.getAgentTeam(projectId, loopId) });

  if (teamQuery.isLoading) return <p>Loading agent team…</p>;
  if (teamQuery.isError || !teamQuery.data) return <p style={{ color: 'crimson' }}>Could not load the staged agent team.</p>;

  return (
    <div>
      <h2>Review the agent team</h2>
      <p style={{ color: '#666' }}>
        Each card below becomes a real Claude Code subagent definition at <code>code/.claude/agents/&lt;name&gt;.md</code> on
        approval. Edit a card directly and save — approval promotes whatever is currently staged.
      </p>
      <AgentTeamEditor team={teamQuery.data} projectId={projectId} loopId={loopId} editable />
      <ReviewActions projectId={projectId} gate="AGENT_DESIGN_REVIEW" canEditContent={false} />
    </div>
  );
}

function ImplementationReview({ projectId, loopId }: { projectId: string; loopId: string }) {
  const diffQuery = useQuery({ queryKey: ['diff', projectId, loopId], queryFn: () => api.getImplementationDiff(projectId, loopId) });
  const completionQuery = useQuery({
    queryKey: ['completion', projectId, loopId],
    queryFn: () => api.getImplementationCompletion(projectId, loopId),
  });

  return (
    <div>
      <h2>Review the implementation</h2>
      {completionQuery.data && (
        <div style={{ marginBottom: '1rem' }}>
          <p>{completionQuery.data.summary}</p>
          {completionQuery.data.knownIssues.length > 0 && (
            <>
              <strong>Known issues:</strong>
              <ul>{completionQuery.data.knownIssues.map((k, i) => <li key={i}>{k}</li>)}</ul>
            </>
          )}
        </div>
      )}
      {diffQuery.isLoading && <p>Loading diff…</p>}
      {diffQuery.data !== undefined && <DiffViewer diff={diffQuery.data} />}
      <ReviewActions projectId={projectId} gate="IMPLEMENTATION_REVIEW" canEditContent={false} />
    </div>
  );
}

export function ReviewPage() {
  const { id } = useParams<{ id: string }>();
  const projectId = id!;
  const stateQuery = useQuery({ queryKey: ['state', projectId], queryFn: () => api.getState(projectId) });

  if (stateQuery.isLoading) return <p>Loading…</p>;
  const state = stateQuery.data?.state;

  if (!state || state.currentStatus !== 'awaiting_review') {
    return <Navigate to={`/projects/${projectId}`} replace />;
  }

  return (
    <div>
      <p>
        <Link to={`/projects/${projectId}`}>&larr; Back to project</Link>
      </p>
      {state.currentStage === 'PLAN_REVIEW' && <PlanReview projectId={projectId} loopId={state.currentLoopId} />}
      {state.currentStage === 'AGENT_DESIGN_REVIEW' && <AgentDesignReview projectId={projectId} loopId={state.currentLoopId} />}
      {state.currentStage === 'IMPLEMENTATION_REVIEW' && <ImplementationReview projectId={projectId} loopId={state.currentLoopId} />}
    </div>
  );
}
