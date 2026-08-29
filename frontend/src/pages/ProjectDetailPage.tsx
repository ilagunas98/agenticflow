import { Link, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type PipelineState, type SpendRecord, type Stage, type StageBudget } from '../api/client';
import { useProjectEvents } from '../api/useProjectEvents';
import { StageTimeline } from '../components/StageTimeline';
import { StatusBadge } from '../components/StatusBadge';
import { LiveOutputStream } from '../components/LiveOutputStream';
import { RemotePanel } from '../components/RemotePanel';

const CLAUDE_STAGES: Stage[] = ['PLANNING', 'AGENT_DESIGN', 'IMPLEMENTATION', 'BUGFIX'];
const STARTABLE_STATUSES = new Set(['pending', 'rejected', 'failed', 'failed_interrupted']);
const FAILED_STATUSES = new Set(['failed', 'failed_interrupted']);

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

/**
 * What this loop's stages have cost so far against their caps. A stage that hits
 * its cap refuses to start, so this is the thing to look at when a Start button
 * starts returning an error instead of running.
 */
function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(n);
}

/**
 * Input tokens and what share of them came from cache. Absent for records
 * written before token accounting existed, so it renders nothing rather than
 * a row of zeroes.
 */
function tokenLine(record: SpendRecord): string | null {
  const input = record.inputTokens ?? 0;
  const cacheRead = record.cacheReadInputTokens ?? 0;
  const cacheWrite = record.cacheCreationInputTokens ?? 0;
  const total = input + cacheRead + cacheWrite;
  if (total === 0) return null;
  const pct = Math.round((cacheRead / total) * 100);
  return `${formatTokens(total)} in · ${pct}% cached`;
}

function SpendSummary({
  state,
  spend,
  budgets,
}: {
  state: PipelineState;
  spend: Record<string, SpendRecord>;
  budgets?: Record<string, StageBudget>;
}) {
  const rows = CLAUDE_STAGES.map((stage) => ({
    stage,
    record: spend[`${state.currentLoopId}:${stage}`],
    budget: budgets?.[stage],
  })).filter((r) => r.record);

  if (rows.length === 0) return null;
  const total = rows.reduce((sum, r) => sum + (r.record?.costUsd ?? 0), 0);
  const totalTokens = rows.reduce(
    (sum, r) => sum + (r.record?.inputTokens ?? 0) + (r.record?.cacheReadInputTokens ?? 0),
    0,
  );

  return (
    <div className="section">
      <div className="section-title">
        Spend this loop — ${total.toFixed(3)}
        {totalTokens > 0 && (
          <span className="muted" style={{ fontWeight: 400 }}> · {formatTokens(totalTokens)} input tokens</span>
        )}
      </div>
      <div className="row" style={{ gap: 'var(--space-4)', flexWrap: 'wrap' }}>
        {rows.map(({ stage, record, budget }) => {
          const exhausted = budget ? record!.costUsd >= budget.maxBudgetUsd : false;
          return (
            <div key={stage} className="card card-tight" style={{ minWidth: 180 }}>
              <div className="muted mono" style={{ fontSize: '0.72rem' }}>
                {titleCase(stage)}
              </div>
              <div
                style={{
                  fontSize: '1.05rem',
                  fontWeight: 700,
                  color: exhausted ? 'var(--status-danger)' : 'var(--text-primary)',
                }}
              >
                ${record!.costUsd.toFixed(3)}
                {budget && <span className="muted" style={{ fontWeight: 400, fontSize: '0.8rem' }}> / ${budget.maxBudgetUsd}</span>}
              </div>
              <div className="muted" style={{ fontSize: '0.72rem' }}>
                {record!.runs} run{record!.runs === 1 ? '' : 's'}
                {exhausted && ' · budget exhausted'}
              </div>
              {tokenLine(record!) && (
                <div className="muted mono" style={{ fontSize: '0.68rem' }}>{tokenLine(record!)}</div>
              )}
            </div>
          );
        })}
      </div>
    </div>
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
    mutationFn: (opts: { resume?: boolean } = {}) => api.startStage(projectId, opts),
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
  const resumable = stateQuery.data?.resumable;
  const spend = stateQuery.data?.spend ?? {};
  const stageBudgets = stateQuery.data?.stageBudgets;
  const autoAdvance = stateQuery.data?.autoAdvance ?? false;

  const canStartStage =
    state && CLAUDE_STAGES.includes(state.currentStage) && STARTABLE_STATUSES.has(state.currentStatus);
  const hasFailed = state && FAILED_STATUSES.has(state.currentStatus);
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
            <div className="row" style={{ gap: 6, justifyContent: 'flex-end' }}>
              {autoAdvance && (
                <span
                  className="badge"
                  title="Approving a gate starts the next stage automatically. Gates themselves are never auto-approved."
                  style={{
                    color: 'var(--accent-cyan)',
                    background: 'rgba(34,211,238,0.1)',
                    borderColor: 'rgba(34,211,238,0.25)',
                  }}
                >
                  Auto-advance
                </span>
              )}
              <StatusBadge status={state.currentStatus} />
            </div>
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
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => startStage.mutate({})}
            disabled={startStage.isPending}
          >
            {startStage.isPending
              ? 'Starting…'
              : `${hasFailed ? 'Retry' : 'Start'} ${titleCase(state!.currentStage)}`}
          </button>
        )}
        {/* Resuming continues the interrupted SDK session instead of re-running
            the stage from scratch — only offered when one was actually recorded. */}
        {hasFailed && resumable?.resumable && (
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => startStage.mutate({ resume: true })}
            disabled={startStage.isPending}
            title={`Continue SDK session ${resumable.sdkSessionId}`}
          >
            Resume where it stopped
          </button>
        )}
        {needsReview && (
          <Link to={`/projects/${projectId}/review`} className="btn btn-primary">
            {REVIEW_LABELS[state!.currentStage] ?? 'Review'} →
          </Link>
        )}
        <Link to={`/projects/${projectId}/ideation`} className="btn btn-ghost">
          Ideation
        </Link>
        <Link to={`/projects/${projectId}/knowledge`} className="btn btn-ghost">
          Knowledge base
        </Link>
      </div>
      {startStage.isError && <p className="callout-error">{(startStage.error as Error).message}</p>}
      {hasFailed && !resumable?.resumable && resumable?.reason && (
        <p className="callout-info">Can&apos;t resume: {resumable.reason}</p>
      )}

      {needsNewLoop && (
        <div className="section">
          <div className="card stack">
            <h3 style={{ margin: 0 }}>
              {project.currentLoop > 0 ? `Loop ${project.currentLoop} is done` : 'No loop running yet'}
            </h3>
            <p className="field-hint" style={{ margin: 0 }}>
              {project.currentLoop > 0
                ? 'Pick the next idea from the ideation inbox — including anything the repo watcher suggested from the work that just landed.'
                : 'Add an idea to the ideation inbox to start the first loop.'}
            </p>
            <Link to={`/projects/${projectId}/ideation`} className="btn btn-primary" style={{ alignSelf: 'flex-start' }}>
              Open ideation inbox →
            </Link>
          </div>
        </div>
      )}

      {state && <SpendSummary state={state} spend={spend} budgets={stageBudgets} />}

      <RemotePanel projectId={projectId} />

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
