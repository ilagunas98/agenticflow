import { useState } from 'react';
import { Link, Navigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  api,
  PipelineApiError,
  STAGES,
  type ReviewInput,
  type ScheduleTrigger,
  type Stage,
} from '../api/client';
import { MarkdownViewer } from '../components/MarkdownViewer';
import { DiffViewer } from '../components/DiffViewer';
import { AgentTeamEditor } from '../components/AgentTeamEditor';
import { UsageWarningBanner } from '../components/UsageWarningBanner';

const REWIND_SOURCE: Partial<Record<Stage, Stage>> = {
  PLAN_REVIEW: 'PLANNING',
  AGENT_DESIGN_REVIEW: 'AGENT_DESIGN',
  IMPLEMENTATION_REVIEW: 'IMPLEMENTATION',
};

/** The stage an approval advances into — what auto-advance will launch. */
const APPROVES_INTO: Partial<Record<Stage, Stage>> = {
  PLAN_REVIEW: 'AGENT_DESIGN',
  AGENT_DESIGN_REVIEW: 'IMPLEMENTATION',
  IMPLEMENTATION_REVIEW: 'BUGFIX',
};

function humanize(stage: Stage): string {
  return stage
    .toLowerCase()
    .split('_')
    .map((w) => w[0]!.toUpperCase() + w.slice(1))
    .join(' ');
}

function rewindOptions(gate: Stage): Stage[] {
  const source = REWIND_SOURCE[gate];
  if (!source) return [];
  const sourceIndex = STAGES.indexOf(source);
  return STAGES.slice(0, sourceIndex).filter((s) => ['PLANNING', 'AGENT_DESIGN', 'IMPLEMENTATION', 'BUGFIX'].includes(s));
}

type ScheduleMode = 'now' | 'next_5h_reset' | 'next_weekly_reset' | 'at';

const SCHEDULE_MODES: Array<{ mode: ScheduleMode; label: string }> = [
  { mode: 'now', label: 'Now' },
  { mode: 'next_5h_reset', label: 'At the next 5-hour usage reset' },
  { mode: 'next_weekly_reset', label: 'At the next weekly usage reset' },
  { mode: 'at', label: 'At a specific time' },
];

/**
 * The picker's state as the API's `ScheduleTrigger`, or `undefined` for "Now" —
 * which is what makes `applyReview` take its auto-advance branch instead of
 * creating a scheduled task.
 */
function toScheduleTrigger(mode: ScheduleMode, runAtLocal: string): ScheduleTrigger | undefined {
  if (mode === 'now') return undefined;
  if (mode !== 'at') return { type: mode };
  const ms = Date.parse(runAtLocal);
  return Number.isNaN(ms) ? undefined : { type: 'at', runAt: new Date(ms).toISOString() };
}

/**
 * `at` needs a real, future timestamp before we let the decision through.
 * The server enforces this too (`scheduleTriggerInputSchema` refuses an
 * unparseable or already-past `runAt` with a 400), so this is no longer the
 * only guard — it stays because disabling the button is a better answer than
 * a round-trip that comes back rejected with the decision unapplied.
 */
function scheduleIsReady(mode: ScheduleMode, runAtLocal: string): boolean {
  if (mode !== 'at') return true;
  const ms = Date.parse(runAtLocal);
  return !Number.isNaN(ms) && ms > Date.now();
}

function describeStart(mode: ScheduleMode, runAtLocal: string): string {
  switch (mode) {
    case 'next_5h_reset':
      return 'at the next 5-hour usage reset';
    case 'next_weekly_reset':
      return 'at the next weekly usage reset';
    case 'at': {
      const ms = Date.parse(runAtLocal);
      return Number.isNaN(ms) ? 'at the time you pick' : `at ${new Date(ms).toLocaleString()}`;
    }
    default:
      return 'immediately';
  }
}

/**
 * One selector shared by both decisions rather than one per button: the button
 * you press already says which decision you meant, and two copies of this state
 * could disagree. Mirrors how `notes`/`rewindTo` are held once here too.
 */
function ScheduleChoice({
  mode,
  runAtLocal,
  onMode,
  onRunAt,
  disabled,
}: {
  mode: ScheduleMode;
  runAtLocal: string;
  onMode: (mode: ScheduleMode) => void;
  onRunAt: (value: string) => void;
  disabled?: boolean;
}) {
  return (
    <div className="field" style={{ marginBottom: 'var(--space-3)' }}>
      <span className="field-label">When to start the next stage (applies to approve and reject alike)</span>
      <div className="stack" style={{ gap: 4 }}>
        {SCHEDULE_MODES.map(({ mode: m, label }) => (
          <label key={m} className="checkbox-pill" style={{ alignSelf: 'flex-start' }}>
            <input
              type="radio"
              name="schedule-mode"
              checked={mode === m}
              onChange={() => onMode(m)}
              disabled={disabled}
            />
            {label}
          </label>
        ))}
      </div>
      {mode === 'at' && (
        <input
          type="datetime-local"
          value={runAtLocal}
          onChange={(e) => onRunAt(e.target.value)}
          disabled={disabled}
          style={{ marginTop: 6, maxWidth: 260 }}
        />
      )}
    </div>
  );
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
  const [scheduleMode, setScheduleMode] = useState<ScheduleMode>('now');
  const [runAtLocal, setRunAtLocal] = useState('');
  const options = rewindOptions(gate);

  // Already in cache from the page's own state query — this is a read, not a refetch.
  const stateQuery = useQuery({ queryKey: ['state', projectId], queryFn: () => api.getState(projectId) });
  const autoAdvance = stateQuery.data?.autoAdvance ?? false;
  const approvesInto = APPROVES_INTO[gate];
  const redoes = rewindTo || REWIND_SOURCE[gate];

  const schedule = toScheduleTrigger(scheduleMode, runAtLocal);
  const scheduleReady = scheduleIsReady(scheduleMode, runAtLocal);
  const withSchedule = (input: ReviewInput): ReviewInput => (schedule ? { ...input, schedule } : input);

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['state', projectId] });
    void queryClient.invalidateQueries({ queryKey: ['projects'] });
    // A decision may have just armed (or replaced) this project's one task.
    void queryClient.invalidateQueries({ queryKey: ['schedule', projectId] });
  };

  // Both decisions post through the same gated route (`POST /:id/stage/review`),
  // so approve/reject share one mutation — that keeps the 409 high-usage
  // handling (which needs to resubmit the exact same body with
  // acknowledgeRisks: true) in one place instead of two.
  const [lastInput, setLastInput] = useState<ReviewInput | null>(null);
  const submitReview = useMutation({
    mutationFn: (input: ReviewInput) => api.review(projectId, input),
    onSuccess: invalidate,
  });
  const runReview = (input: ReviewInput) => {
    setLastInput(input);
    submitReview.mutate(input);
  };

  const approve = {
    isPending: submitReview.isPending,
    mutate: () =>
      runReview(
        withSchedule(
          canEditContent && editedContent !== undefined
            ? { status: 'edited', editedContent }
            : { status: 'approved' },
        ),
      ),
  };

  const reject = {
    isPending: submitReview.isPending,
    mutate: () =>
      runReview(
        withSchedule({ status: 'rejected', notes: notes || undefined, rewindTo: rewindTo || undefined }),
      ),
  };

  return (
    <div className="card" style={{ marginTop: 'var(--space-5)', borderColor: 'var(--border-accent)' }}>
      <div className="section-title" style={{ marginBottom: 'var(--space-3)' }}>
        Decision
      </div>
      {/* With auto-advance on, a decision here is also the "go" for the next
          stage — say so before they click, not after it's already running. */}
      {schedule ? (
        <p className="callout-info" style={{ marginBottom: 'var(--space-3)' }}>
          Your decision is recorded <strong>now</strong> — only the next stage's start is deferred. Approving will start{' '}
          <strong>{approvesInto ? humanize(approvesInto) : 'the next stage'}</strong>, and rejecting will re-run{' '}
          <strong>{redoes ? humanize(redoes) : 'this stage'}</strong>, {describeStart(scheduleMode, runAtLocal)}. This
          happens even with auto-advance off, and replaces any task already scheduled for this project.
        </p>
      ) : (
        autoAdvance && (
          <p className="callout-info" style={{ marginBottom: 'var(--space-3)' }}>
            Auto-advance is on: approving starts{' '}
            <strong>{approvesInto ? humanize(approvesInto) : 'the next stage'}</strong> immediately, and rejecting
            re-runs <strong>{redoes ? humanize(redoes) : 'this stage'}</strong> with your notes.
          </p>
        )
      )}
      <ScheduleChoice
        mode={scheduleMode}
        runAtLocal={runAtLocal}
        onMode={setScheduleMode}
        onRunAt={setRunAtLocal}
        disabled={approve.isPending || reject.isPending}
      />
      {!scheduleReady && (
        <p className="callout-warn" style={{ marginBottom: 'var(--space-3)' }}>
          Pick a time in the future to schedule this decision.
        </p>
      )}
      <button type="button" className="btn btn-primary" onClick={() => approve.mutate()} disabled={approve.isPending || reject.isPending || !scheduleReady}>
        {canEditContent && editedContent !== undefined ? 'Save edits & approve' : '✓ Approve'}
      </button>

      <div className="stack" style={{ marginTop: 'var(--space-4)' }}>
        <label className="field">
          <span className="field-label">Rejection notes (fed back to Claude if you reject)</span>
          <textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} />
        </label>
        {options.length > 0 && (
          <label className="field" style={{ maxWidth: 320 }}>
            <span className="field-label">Rewind to (optional — default redoes just this stage)</span>
            <select value={rewindTo} onChange={(e) => setRewindTo(e.target.value as Stage | '')}>
              <option value="">(redo {REWIND_SOURCE[gate]} only)</option>
              {options.map((s) => (
                <option key={s} value={s}>
                  Rewind to {s}
                </option>
              ))}
            </select>
          </label>
        )}
        <button type="button" className="btn btn-danger" onClick={() => reject.mutate()} disabled={approve.isPending || reject.isPending || !scheduleReady} style={{ alignSelf: 'flex-start' }}>
          ✕ Reject
        </button>
      </div>

      {submitReview.isError && submitReview.error instanceof PipelineApiError && lastInput ? (
        <div style={{ marginTop: 'var(--space-3)' }}>
          <UsageWarningBanner
            message={submitReview.error.message}
            breaches={submitReview.error.breaches}
            pending={submitReview.isPending}
            onProceed={() => runReview({ ...lastInput, acknowledgeRisks: true })}
            onCancel={() => submitReview.reset()}
            onSchedule={(trigger) => runReview({ ...lastInput, schedule: trigger })}
            schedulePending={submitReview.isPending}
          />
        </div>
      ) : (
        submitReview.isError && (
          <p className="callout-error" style={{ marginTop: 'var(--space-3)' }}>
            {(submitReview.error as Error).message}
          </p>
        )
      )}
    </div>
  );
}

function PlanReview({ projectId, loopId }: { projectId: string; loopId: string }) {
  const planQuery = useQuery({ queryKey: ['plan', projectId, loopId], queryFn: () => api.getPlan(projectId, loopId) });
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');

  if (planQuery.isLoading) return <p className="muted">Loading plan…</p>;
  if (planQuery.isError || !planQuery.data) return <p className="callout-error">Could not load the plan.</p>;

  const { frontmatter, markdown } = planQuery.data;

  return (
    <div>
      <h2>Review the plan</h2>
      {typeof frontmatter.summary === 'string' && (
        <p style={{ fontStyle: 'italic', marginTop: 6 }}>{frontmatter.summary}</p>
      )}
      {Array.isArray(frontmatter.risks) && frontmatter.risks.length > 0 && (
        <div className="section">
          <div className="section-title">Risks</div>
          <ul style={{ margin: 0, paddingLeft: '1.2em', color: 'var(--text-secondary)' }}>
            {frontmatter.risks.map((r, i) => (
              <li key={i}>{String(r)}</li>
            ))}
          </ul>
        </div>
      )}
      {Array.isArray(frontmatter.openQuestions) && frontmatter.openQuestions.length > 0 && (
        <div className="section">
          <div className="section-title">Open questions</div>
          <ul style={{ margin: 0, paddingLeft: '1.2em', color: 'var(--text-secondary)' }}>
            {frontmatter.openQuestions.map((q, i) => (
              <li key={i}>{String(q)}</li>
            ))}
          </ul>
        </div>
      )}
      {Array.isArray(frontmatter.stageEstimates) && frontmatter.stageEstimates.length > 0 && (
        <div className="section">
          <div className="section-title">Estimated token spend</div>
          <ul style={{ margin: 0, paddingLeft: '1.2em', color: 'var(--text-secondary)' }}>
            {frontmatter.stageEstimates.map((e, i) => (
              <li key={i}>
                <strong style={{ color: 'var(--text-primary)' }}>{humanize(e.stage as Stage)}</strong> — ~
                {e.estimatedTokens.toLocaleString()} tokens: {e.rationale}
              </li>
            ))}
          </ul>
        </div>
      )}

      {!editing ? (
        <>
          <div className="card section">
            <MarkdownViewer markdown={markdown} />
          </div>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              setDraft(markdown);
              setEditing(true);
            }}
            style={{ marginTop: 'var(--space-3)' }}
          >
            Edit plan text
          </button>
        </>
      ) : (
        <div className="section">
          <textarea value={draft} onChange={(e) => setDraft(e.target.value)} rows={16} />
          <button type="button" className="btn btn-sm" onClick={() => setEditing(false)} style={{ marginTop: 'var(--space-3)' }}>
            Done editing
          </button>
        </div>
      )}

      <ReviewActions projectId={projectId} gate="PLAN_REVIEW" canEditContent={editing} editedContent={editing ? draft : undefined} />
    </div>
  );
}

function AgentDesignReview({ projectId, loopId }: { projectId: string; loopId: string }) {
  const teamQuery = useQuery({ queryKey: ['agent-team', projectId, loopId], queryFn: () => api.getAgentTeam(projectId, loopId) });

  if (teamQuery.isLoading) return <p className="muted">Loading agent team…</p>;
  if (teamQuery.isError || !teamQuery.data) return <p className="callout-error">Could not load the staged agent team.</p>;

  return (
    <div>
      <h2>Review the agent team</h2>
      <p className="callout-info section">
        Each card below becomes a real Claude Code subagent definition at <code>code/.claude/agents/&lt;name&gt;.md</code> on
        approval. Edit a card directly and save — approval promotes whatever is currently staged.
      </p>
      <div className="section">
        <AgentTeamEditor team={teamQuery.data} projectId={projectId} loopId={loopId} editable />
      </div>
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
        <div className="card section">
          <p>{completionQuery.data.summary}</p>
          {completionQuery.data.knownIssues.length > 0 && (
            <div style={{ marginTop: 'var(--space-3)' }}>
              <div className="section-title">Known issues</div>
              <ul style={{ margin: 0, paddingLeft: '1.2em', color: 'var(--text-secondary)' }}>
                {completionQuery.data.knownIssues.map((k, i) => (
                  <li key={i}>{k}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
      {diffQuery.isLoading && <p className="muted">Loading diff…</p>}
      {diffQuery.data !== undefined && (
        <div className="section">
          <DiffViewer diff={diffQuery.data} />
        </div>
      )}
      <ReviewActions projectId={projectId} gate="IMPLEMENTATION_REVIEW" canEditContent={false} />
    </div>
  );
}

export function ReviewPage() {
  const { id } = useParams<{ id: string }>();
  const projectId = id!;
  const stateQuery = useQuery({ queryKey: ['state', projectId], queryFn: () => api.getState(projectId) });

  if (stateQuery.isLoading) return <p className="muted">Loading…</p>;
  const state = stateQuery.data?.state;

  if (!state || state.currentStatus !== 'awaiting_review') {
    return <Navigate to={`/projects/${projectId}`} replace />;
  }

  const autonomous = stateQuery.data?.autonomous ?? false;

  return (
    <div className="page-narrow">
      <Link to={`/projects/${projectId}`} className="back-link">
        &larr; Back to project
      </Link>
      {/* Best-effort UX only: the backend can auto-approve this same gate in
          the background while this page is open (Autonomous Mode's
          triggerAutonomousReview), and that race is expected and already
          tolerated server-side — this banner is just advance notice. */}
      {autonomous && (
        <p className="callout-info section">
          This loop is in Autonomous Mode — this gate will be approved automatically unless plan usage is high. You
          can still decide manually before it does.
        </p>
      )}
      {state.currentStage === 'PLAN_REVIEW' && <PlanReview projectId={projectId} loopId={state.currentLoopId} />}
      {state.currentStage === 'AGENT_DESIGN_REVIEW' && <AgentDesignReview projectId={projectId} loopId={state.currentLoopId} />}
      {state.currentStage === 'IMPLEMENTATION_REVIEW' && <ImplementationReview projectId={projectId} loopId={state.currentLoopId} />}
    </div>
  );
}
