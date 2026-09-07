import { useState } from 'react';
import { Link, Navigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  api,
  PipelineApiError,
  STAGES,
  type ReviewInput,
  type Stage,
} from '../api/client';
import { MarkdownViewer } from '../components/MarkdownViewer';
import { DiffViewer } from '../components/DiffViewer';
import { AgentTeamEditor } from '../components/AgentTeamEditor';
import { UsageWarningBanner } from '../components/UsageWarningBanner';
import {
  ScheduleChoice,
  type ScheduleMode,
  toScheduleTrigger,
  scheduleIsReady,
  describeStart,
} from '../components/ScheduleChoice';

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

/** A question's local answer state — `option` is the selected radio's
 * value (empty when none picked), `custom` is the free-text textarea. */
interface QuestionAnswerState {
  option: string;
  custom: string;
}

/**
 * Derives the `questionAnswers` array to submit from the reviewer's local
 * per-question state. A question with neither an option nor custom text is
 * omitted entirely — silence isn't an answer.
 */
function deriveQuestionAnswers(
  openQuestions: Array<{ question: string; options: string[] }>,
  answers: Record<number, QuestionAnswerState>,
): Array<{ question: string; answer: string }> {
  const result: Array<{ question: string; answer: string }> = [];
  for (const [key, state] of Object.entries(answers)) {
    const index = Number(key);
    const question = openQuestions[index];
    if (!question) continue;
    const option = state.option.trim();
    const custom = state.custom.trim();
    if (!option && !custom) continue;
    const answer = option && custom ? `${option} — ${custom}` : option || custom;
    result.push({ question: question.question, answer });
  }
  return result;
}

function ReviewActions({
  projectId,
  gate,
  canEditContent,
  editedContent,
  questionAnswers,
}: {
  projectId: string;
  gate: Stage;
  canEditContent: boolean;
  editedContent?: string;
  questionAnswers?: Array<{ question: string; answer: string }>;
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
            ? { status: 'edited', editedContent, questionAnswers }
            : { status: 'approved', questionAnswers },
        ),
      ),
  };

  const reject = {
    isPending: submitReview.isPending,
    mutate: () =>
      runReview(
        withSchedule({
          status: 'rejected',
          notes: notes || undefined,
          rewindTo: rewindTo || undefined,
          questionAnswers,
        }),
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
        label="When to start the next stage (applies to approve and reject alike)"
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
  const [questionState, setQuestionState] = useState<Record<number, QuestionAnswerState>>({});

  if (planQuery.isLoading) return <p className="muted">Loading plan…</p>;
  if (planQuery.isError || !planQuery.data) return <p className="callout-error">Could not load the plan.</p>;

  const { frontmatter, markdown } = planQuery.data;
  const openQuestions = frontmatter.openQuestions ?? [];

  const setOption = (index: number, option: string) =>
    setQuestionState((prev) => ({ ...prev, [index]: { option, custom: prev[index]?.custom ?? '' } }));
  const setCustom = (index: number, custom: string) =>
    setQuestionState((prev) => ({ ...prev, [index]: { option: prev[index]?.option ?? '', custom } }));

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
      {openQuestions.length > 0 && (
        <div className="section">
          <div className="section-title">Open questions</div>
          {openQuestions.map((q, i) => {
            const state = questionState[i];
            return (
              <div key={i} className="card card-tight" style={{ marginBottom: 'var(--space-3)' }}>
                <p style={{ margin: 0 }}>{q.question}</p>
                {q.options.length > 0 && (
                  <div className="row" style={{ gap: 6, marginTop: 'var(--space-2)' }}>
                    {q.options.map((option) => {
                      const checked = state?.option === option;
                      return (
                        <label key={option} className={`checkbox-pill${checked ? ' checked' : ''}`}>
                          <input
                            type="radio"
                            name={`question-${i}`}
                            checked={checked}
                            onChange={() => setOption(i, option)}
                          />{' '}
                          {option}
                        </label>
                      );
                    })}
                  </div>
                )}
                <label className="field" style={{ marginTop: 'var(--space-2)' }}>
                  <span className="field-label">Additional detail (optional)</span>
                  <textarea
                    value={state?.custom ?? ''}
                    onChange={(e) => setCustom(i, e.target.value)}
                    rows={2}
                  />
                </label>
              </div>
            );
          })}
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

      <ReviewActions
        projectId={projectId}
        gate="PLAN_REVIEW"
        canEditContent={editing}
        editedContent={editing ? draft : undefined}
        questionAnswers={deriveQuestionAnswers(openQuestions, questionState)}
      />
    </div>
  );
}

function AgentDesignReview({ projectId, loopId }: { projectId: string; loopId: string }) {
  const teamQuery = useQuery({ queryKey: ['agent-team', projectId, loopId], queryFn: () => api.getAgentTeam(projectId, loopId) });
  const [questionState, setQuestionState] = useState<Record<number, QuestionAnswerState>>({});

  if (teamQuery.isLoading) return <p className="muted">Loading agent team…</p>;
  if (teamQuery.isError || !teamQuery.data) return <p className="callout-error">Could not load the staged agent team.</p>;

  const openQuestions = teamQuery.data.openQuestions ?? [];

  const setOption = (index: number, option: string) =>
    setQuestionState((prev) => ({ ...prev, [index]: { option, custom: prev[index]?.custom ?? '' } }));
  const setCustom = (index: number, custom: string) =>
    setQuestionState((prev) => ({ ...prev, [index]: { option: prev[index]?.option ?? '', custom } }));

  return (
    <div>
      <h2>Review the agent team</h2>
      <p className="callout-info section">
        Each card below becomes a real Claude Code subagent definition at <code>code/.claude/agents/&lt;name&gt;.md</code> on
        approval. Edit a card directly and save — approval promotes whatever is currently staged.
      </p>
      {openQuestions.length > 0 && (
        <div className="section">
          <div className="section-title">Open questions</div>
          {openQuestions.map((q, i) => {
            const state = questionState[i];
            return (
              <div key={i} className="card card-tight" style={{ marginBottom: 'var(--space-3)' }}>
                <p style={{ margin: 0 }}>{q.question}</p>
                {q.options.length > 0 && (
                  <div className="row" style={{ gap: 6, marginTop: 'var(--space-2)' }}>
                    {q.options.map((option) => {
                      const checked = state?.option === option;
                      return (
                        <label key={option} className={`checkbox-pill${checked ? ' checked' : ''}`}>
                          <input
                            type="radio"
                            name={`question-${i}`}
                            checked={checked}
                            onChange={() => setOption(i, option)}
                          />{' '}
                          {option}
                        </label>
                      );
                    })}
                  </div>
                )}
                <label className="field" style={{ marginTop: 'var(--space-2)' }}>
                  <span className="field-label">Additional detail (optional)</span>
                  <textarea
                    value={state?.custom ?? ''}
                    onChange={(e) => setCustom(i, e.target.value)}
                    rows={2}
                  />
                </label>
              </div>
            );
          })}
        </div>
      )}
      <div className="section">
        <AgentTeamEditor team={teamQuery.data} projectId={projectId} loopId={loopId} editable />
      </div>
      <ReviewActions
        projectId={projectId}
        gate="AGENT_DESIGN_REVIEW"
        canEditContent={false}
        questionAnswers={deriveQuestionAnswers(openQuestions, questionState)}
      />
    </div>
  );
}

function ImplementationReview({ projectId, loopId }: { projectId: string; loopId: string }) {
  const diffQuery = useQuery({ queryKey: ['diff', projectId, loopId], queryFn: () => api.getImplementationDiff(projectId, loopId) });
  const completionQuery = useQuery({
    queryKey: ['completion', projectId, loopId],
    queryFn: () => api.getImplementationCompletion(projectId, loopId),
  });
  const agentTeamUtilizationQuery = useQuery({
    queryKey: ['agent-team-utilization', projectId, loopId],
    queryFn: () => api.getAgentTeamUtilization(projectId, loopId),
  });
  const [questionState, setQuestionState] = useState<Record<number, QuestionAnswerState>>({});

  const openQuestions = completionQuery.data?.openQuestions ?? [];

  const setOption = (index: number, option: string) =>
    setQuestionState((prev) => ({ ...prev, [index]: { option, custom: prev[index]?.custom ?? '' } }));
  const setCustom = (index: number, custom: string) =>
    setQuestionState((prev) => ({ ...prev, [index]: { option: prev[index]?.option ?? '', custom } }));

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
          {completionQuery.data.agentInvocationsSummary && completionQuery.data.agentInvocationsSummary.count > 0 && (
            <p className="muted" style={{ marginTop: 'var(--space-2)' }}>
              Delegated {completionQuery.data.agentInvocationsSummary.count} time(s) to:{' '}
              {completionQuery.data.agentInvocationsSummary.subagents.join(', ')}
            </p>
          )}
        </div>
      )}
      {agentTeamUtilizationQuery.data && agentTeamUtilizationQuery.data.proposedAgents.length > 0 && (
        <p className="muted">
          Agent team utilization: {agentTeamUtilizationQuery.data.invokedAgents.length} of{' '}
          {agentTeamUtilizationQuery.data.proposedAgents.length} proposed agents invoked
        </p>
      )}
      {openQuestions.length > 0 && (
        <div className="section">
          <div className="section-title">Open questions</div>
          {openQuestions.map((q, i) => {
            const state = questionState[i];
            return (
              <div key={i} className="card card-tight" style={{ marginBottom: 'var(--space-3)' }}>
                <p style={{ margin: 0 }}>{q.question}</p>
                {q.options.length > 0 && (
                  <div className="row" style={{ gap: 6, marginTop: 'var(--space-2)' }}>
                    {q.options.map((option) => {
                      const checked = state?.option === option;
                      return (
                        <label key={option} className={`checkbox-pill${checked ? ' checked' : ''}`}>
                          <input
                            type="radio"
                            name={`question-${i}`}
                            checked={checked}
                            onChange={() => setOption(i, option)}
                          />{' '}
                          {option}
                        </label>
                      );
                    })}
                  </div>
                )}
                <label className="field" style={{ marginTop: 'var(--space-2)' }}>
                  <span className="field-label">Additional detail (optional)</span>
                  <textarea
                    value={state?.custom ?? ''}
                    onChange={(e) => setCustom(i, e.target.value)}
                    rows={2}
                  />
                </label>
              </div>
            );
          })}
        </div>
      )}
      {diffQuery.isLoading && <p className="muted">Loading diff…</p>}
      {diffQuery.data !== undefined && (
        <div className="section">
          <DiffViewer diff={diffQuery.data} />
        </div>
      )}
      <ReviewActions
        projectId={projectId}
        gate="IMPLEMENTATION_REVIEW"
        canEditContent={false}
        questionAnswers={deriveQuestionAnswers(openQuestions, questionState)}
      />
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
