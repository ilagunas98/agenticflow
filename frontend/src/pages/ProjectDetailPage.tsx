import { useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  api,
  PipelineApiError,
  type PipelineState,
  type ScheduleTrigger,
  type SpendRecord,
  type Stage,
  type StageTokenEstimate,
} from '../api/client';
import { LoopRing } from '../components/LoopRing';
import { DeleteProjectPanel } from '../components/DeleteProjectPanel';
import { ProportionBar } from '../components/charts/ProportionBar';
import { Sparkline } from '../components/charts/Sparkline';
import {
  estimatesForLoop,
  formatDuration,
  formatRelative,
  loopStats,
  reviewTurnaround,
  spendByLoop,
  stageDurations,
  sumTokenTotals,
  tokenTotals,
  formatTokens,
} from '../lib/pipelineMetrics';
import { useProjectEvents, type PipelineEvent } from '../api/useProjectEvents';
import { useLoopTitles } from '../lib/useLoopTitles';
import { StageTimeline } from '../components/StageTimeline';
import { StatusBadge } from '../components/StatusBadge';
import { LiveOutputStream } from '../components/LiveOutputStream';
import { RemotePanel } from '../components/RemotePanel';
import { RetentionPanel } from '../components/RetentionPanel';
import { SchedulePanel } from '../components/SchedulePanel';
import { RetrySuggestionPanel } from '../components/RetrySuggestionPanel';
import { ScheduledTaskPanel } from '../components/ScheduledTaskPanel';
import { UsageWarningBanner } from '../components/UsageWarningBanner';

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
 * What this loop's stages have cost so far. Purely observational — there are no
 * spend caps and nothing here gates a stage; it is how you notice a stage that
 * is burning more than you expected, in time to stop it yourself.
 */
function SpendSummary({
  state,
  spend,
  tokenEstimates,
}: {
  state: PipelineState;
  spend: Record<string, SpendRecord>;
  tokenEstimates: Record<string, StageTokenEstimate>;
}) {
  const loopEstimates = estimatesForLoop(tokenEstimates, state.currentLoopId);
  // A row earns its place with an actual spend record OR an estimate for a
  // stage that hasn't run yet — not just the former, so the card can show
  // what's coming as well as what's already been spent.
  const rows = CLAUDE_STAGES.map((stage) => ({
    stage,
    record: spend[`${state.currentLoopId}:${stage}`] as SpendRecord | undefined,
    estimate: loopEstimates[stage] as StageTokenEstimate | undefined,
  })).filter((r) => r.record || r.estimate);

  if (rows.length === 0) return null;
  const total = rows.reduce((sum, r) => sum + (r.record?.costUsd ?? 0), 0);
  // null, not zero, when this ledger predates token accounting entirely.
  const tokens = sumTokenTotals(rows.flatMap((r) => (r.record ? [r.record] : [])));

  return (
    <div className="section">
      <div className="section-title">
        Spend this loop — ${total.toFixed(3)}
        {tokens && (
          <span className="muted" style={{ fontWeight: 400 }}>
            {' '}· {formatTokens(tokens.totalInput)} in · {formatTokens(tokens.output)} out
            {tokens.totalInput > 0 && ` · ${Math.round((tokens.cacheRead / tokens.totalInput) * 100)}% cached`}
          </span>
        )}
      </div>
      <div className="stat-grid">
        {rows.map(({ stage, record, estimate }) => {
          const stageTokens = record ? tokenTotals(record) : null;
          return (
            <div key={stage} className="stat">
              <span className="stat-label">{titleCase(stage)}</span>
              {record ? (
                <>
                  <span className="stat-value">${record.costUsd.toFixed(3)}</span>
                  <span className="stat-sub">
                    {record.runs} run{record.runs === 1 ? '' : 's'}
                  </span>
                  {(stageTokens || estimate) && (
                    <span className="stat-sub mono">
                      {stageTokens &&
                        `${formatTokens(stageTokens.totalInput)} in · ${formatTokens(stageTokens.output)} out`}
                      {stageTokens && stageTokens.cacheWrite > 0 && ` · ${formatTokens(stageTokens.cacheWrite)} cache write`}
                      {estimate && `${stageTokens ? ' · ' : ''}est. ~${formatTokens(estimate.estimatedTokens)}`}
                    </span>
                  )}
                </>
              ) : (
                <span className="stat-sub">Not started — est. ~{formatTokens(estimate!.estimatedTokens)} tokens</span>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

/**
 * Autonomous Mode's confirm-gated "turn it off" control. Mirrors
 * `RetrySuggestionPanel`'s pattern exactly (a two-step confirm whose commit
 * button stays disabled until an explicit risk-acknowledgement checkbox is
 * ticked) rather than the plainer two-click confirm `RetentionPanel`/
 * `RemotePanel`'s detach use — turning this off changes how the rest of the
 * loop behaves, which is closer to "consequential" than "destructive but
 * undoable".
 */
function AutonomousModeCard({
  projectId,
  updatedAt,
}: {
  projectId: string;
  updatedAt?: string;
}) {
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);

  const turnOff = useMutation({
    mutationFn: () => api.setAutonomousMode(projectId, false),
    onSuccess: () => {
      setConfirming(false);
      setAcknowledged(false);
      void queryClient.invalidateQueries({ queryKey: ['state', projectId] });
    },
  });

  return (
    <div className="card stack" style={{ borderColor: 'var(--border-accent)' }}>
      <div>
        <strong>Autonomous Mode is on for this loop.</strong>
        <p className="field-hint" style={{ margin: '4px 0 0' }}>
          Every remaining review gate in this loop approves itself automatically unless plan usage is high, and the
          loop ends in a pull request instead of a review queue.{' '}
          <Link to="/help#autonomous-mode" className="help-link">
            How this works →
          </Link>
        </p>
        {updatedAt && (
          <p className="muted" style={{ margin: '4px 0 0', fontSize: '0.78rem' }}>
            Turned on {new Date(updatedAt).toLocaleString()}
          </p>
        )}
      </div>
      {!confirming ? (
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          style={{ alignSelf: 'flex-start' }}
          onClick={() => setConfirming(true)}
        >
          Turn off autonomous mode
        </button>
      ) : (
        <div className="stack" style={{ gap: 8 }}>
          <label className="checkbox-pill" style={{ alignSelf: 'flex-start' }}>
            <input type="checkbox" checked={acknowledged} onChange={(e) => setAcknowledged(e.target.checked)} />
            I understand the remaining review gates in this loop will wait for me instead of approving themselves
          </label>
          <div className="row">
            <button
              type="button"
              className="btn btn-danger btn-sm"
              disabled={!acknowledged || turnOff.isPending}
              onClick={() => turnOff.mutate()}
            >
              {turnOff.isPending ? 'Turning off…' : 'Yes, turn off'}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={turnOff.isPending}
              onClick={() => {
                setConfirming(false);
                setAcknowledged(false);
              }}
            >
              Keep it on
            </button>
          </div>
        </div>
      )}
      {turnOff.isError && <p className="callout-error">{(turnOff.error as Error).message}</p>}
    </div>
  );
}

/**
 * Autonomous Mode ends a loop in a pull request rather than a push, and that
 * is easy to miss buried in the Git remote panel further down the page. This
 * surfaces the most recent `pull_request_opened` event from the page's own
 * SSE buffer prominently near the top instead — that event is only ever
 * published for an autonomous loop's PR attempt (see
 * `orchestrator/autonomousPullRequest.ts`), so its presence here already
 * implies the just-closed loop was autonomous even though `loop_completed`'s
 * own payload (`LoopSummary`) doesn't carry that flag.
 */
function AutonomousPrBanner({ projectId, events }: { projectId: string; events: PipelineEvent[] }) {
  const [dismissedTs, setDismissedTs] = useState<string | null>(null);

  const latest = useMemo(() => {
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i]!.type === 'pull_request_opened') return events[i]!;
    }
    return undefined;
  }, [events]);

  const titles = useLoopTitles(projectId, latest?.loopId ? [latest.loopId] : []);

  if (!latest || latest.ts === dismissedTs) return null;
  const data = latest.data as
    | { ok: boolean; url?: string; number?: number; branch?: string; base?: string; error?: string }
    | undefined;
  if (!data) return null;
  const title = latest.loopId ? titles[latest.loopId] : undefined;

  return (
    <div className={data.ok ? 'callout-info' : 'callout-error'} style={{ marginBottom: 'var(--space-4)' }}>
      <div className="spread" style={{ alignItems: 'flex-start', gap: 'var(--space-3)' }}>
        <div>
          {data.ok ? (
            <>
              Autonomous loop <span className="mono">{latest.loopId}</span>
              {title ? <span className="muted"> ({title})</span> : null} finished and opened{' '}
              {data.url ? (
                <a href={data.url} target="_blank" rel="noreferrer">
                  pull request {data.number ? `#${data.number}` : ''}
                </a>
              ) : (
                'a pull request'
              )}
              {data.branch ? (
                <>
                  {' '}
                  (<span className="mono">{data.branch}</span> → <span className="mono">{data.base}</span>)
                </>
              ) : null}
              . Review it there instead of a review-queue gate.
            </>
          ) : (
            <>
              Autonomous loop <span className="mono">{latest.loopId}</span>
              {title ? <span className="muted"> ({title})</span> : null} finished, but opening its pull request
              failed: {data.error ?? 'unknown error'}. The commits are still on the{' '}
              <span className="mono">{data.branch}</span> branch — see the Git remote panel below.
            </>
          )}
        </div>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => setDismissedTs(latest.ts)}>
          Dismiss
        </button>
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

  // Tracks the options of the most recent Start/Resume click so "Proceed
  // anyway" on a high-usage 409 can resubmit the same call with
  // acknowledgeRisks: true rather than losing which button was pressed.
  const [lastStartOpts, setLastStartOpts] = useState<{ resume?: boolean }>({});
  const startStage = useMutation({
    mutationFn: (opts: { resume?: boolean; acknowledgeRisks?: boolean } = {}) => api.startStage(projectId, opts),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ['state', projectId] }),
  });
  const runStartStage = (opts: { resume?: boolean } = {}) => {
    setLastStartOpts(opts);
    startStage.mutate(opts);
  };

  // `/:id/stage/start` has no inline `schedule` field to resubmit with, unlike
  // the review and loop-start routes — so "Schedule for next reset" here goes
  // through the standalone scheduler route instead of resubmitting this call.
  const scheduleStage = useMutation({
    mutationFn: (trigger: ScheduleTrigger) => api.createSchedule(projectId, { trigger }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['schedule', projectId] });
      void queryClient.invalidateQueries({ queryKey: ['state', projectId] });
      startStage.reset();
    },
  });

  // Built once here (rather than per-row) so `Loop history`, the hero's
  // `loop <loopId>` line and `AutonomousPrBanner` all resolve titles from the
  // same deduped set of queries. Declared above the loading/error early
  // returns below because useLoopTitles is itself a hook and must run
  // unconditionally on every render.
  const history = stateQuery.data?.history ?? [];
  // Not wrapped in useMemo: `history` is itself a fresh array reference on
  // every refetch (this query polls every 5s), so memoizing on it would
  // recompute just as often while adding an extra dependency the linter has
  // to reason about — see useLoopTitles' own note on why recomputing this
  // small array is cheap.
  const loopIdsForTitles = [...new Set(history.map((h) => h.loopId))];
  const loopTitles = useLoopTitles(projectId, loopIdsForTitles);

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
  const resumable = stateQuery.data?.resumable;
  const spend = stateQuery.data?.spend ?? {};
  const tokenEstimates = stateQuery.data?.tokenEstimates ?? {};
  const autoAdvance = stateQuery.data?.autoAdvance ?? false;
  const autonomous = stateQuery.data?.autonomous ?? false;
  const autonomousUpdatedAt = stateQuery.data?.autonomousUpdatedAt;
  const model = stateQuery.data?.model;

  const canStartStage =
    state && CLAUDE_STAGES.includes(state.currentStage) && STARTABLE_STATUSES.has(state.currentStatus);
  const hasFailed = state && FAILED_STATUSES.has(state.currentStatus);
  const needsReview = state?.currentStatus === 'awaiting_review';
  const needsNewLoop = !state || (state.currentStage === 'IDEATION' && state.currentStatus === 'pending');

  // Everything below is derived from `history` and `spend`, both of which this
  // page already fetched and mostly threw away.
  const loops = spendByLoop(spend);
  const stats = loopStats(history);
  const currentLoopId = state?.currentLoopId;
  const totals = {
    loops,
    allLoopsCost: loops.reduce((sum, l) => sum + l.costUsd, 0),
    currentLoopCost: currentLoopId ? (loops.find((l) => l.loopId === currentLoopId)?.costUsd ?? 0) : 0,
    currentElapsed: currentLoopId ? (stats.find((s2) => s2.loopId === currentLoopId)?.elapsedMs ?? null) : null,
    turnaround: reviewTurnaround(history),
    rejections: stats.reduce((sum, s2) => sum + s2.rejections, 0),
  };

  // Stage durations for the current loop, as shares of one bar. A stage still
  // running has no duration yet and is simply absent rather than shown as zero.
  const STAGE_COLORS: Record<string, string> = {
    PLANNING: 'var(--accent-violet)',
    AGENT_DESIGN: '#6366f1',
    IMPLEMENTATION: 'var(--accent-cyan)',
    BUGFIX: 'var(--status-success)',
  };
  const currentStageSegments = currentLoopId
    ? stageDurations(history)
        .filter((d) => d.loopId === currentLoopId && d.ms !== null && d.ms > 0)
        .map((d, i) => ({
          // A stage that was rejected-and-redone (or failed and restarted) runs
          // more than once in a loop, so loopId+stage is not unique — the
          // position in the filtered list is what separates the attempts.
          key: `${d.loopId}:${d.stage}:${i}`,
          value: d.ms ?? 0,
          color: STAGE_COLORS[d.stage] ?? 'var(--border-strong)',
          label: `${titleCase(d.stage)} ${formatDuration(d.ms)}`,
        }))
    : [];

  return (
    <div className="page-wide">
      <Link to="/" className="back-link">
        &larr; All projects
      </Link>

      <AutonomousPrBanner projectId={projectId} events={events} />

      <div className="page-header">
        <div style={{ minWidth: 0 }}>
          <h1>{project.name}</h1>
          <p style={{ marginTop: 4 }}>{project.description}</p>
          <div className="project-card-meta" style={{ marginTop: 8 }}>
            {project.techStack && <span>{project.techStack}</span>}
            {project.techStack && <span aria-hidden="true">·</span>}
            <span>created {formatRelative(project.createdAt)}</span>
          </div>
        </div>
        {state && (
          <div style={{ textAlign: 'right' }}>
            <div className="mono muted" style={{ marginBottom: 6 }}>
              loop {state.currentLoopId}
              {loopTitles[state.currentLoopId] ? ` (${loopTitles[state.currentLoopId]})` : ''}
            </div>
            <div className="row" style={{ gap: 6, justifyContent: 'flex-end' }}>
              {autoAdvance && (
                <span
                  className="badge badge-cyan"
                  title="Approving a gate starts the next stage automatically. Gates themselves are never auto-approved."
                >
                  Auto-advance
                </span>
              )}
              {autonomous && (
                <span
                  className="badge badge-violet"
                  title="This loop's review gates approve themselves automatically unless plan usage is high, and it ends in a pull request."
                >
                  Autonomous
                </span>
              )}
              {model && model !== 'inherit' && (
                <span
                  className="badge badge-cyan"
                  title="The model picked for this loop's own pipeline stages, fixed for the whole loop."
                >
                  Model: {model.charAt(0).toUpperCase() + model.slice(1)}
                </span>
              )}
              <StatusBadge status={state.currentStatus} />
            </div>
          </div>
        )}
      </div>

      {state && (
        <div className="card dash-hero" style={{ marginBottom: 'var(--space-5)' }}>
          <LoopRing
            currentStage={state.currentStage}
            currentStatus={state.currentStatus}
            size={148}
            centerLabel={`$${totals.currentLoopCost.toFixed(2)}`}
            centerSub="this loop"
          />
          <div className="dash-hero-main">
            <StageTimeline
              currentStage={state.currentStage}
              currentStatus={state.currentStatus}
              tokenEstimates={tokenEstimates}
              loopId={state.currentLoopId}
            />
            {currentStageSegments.length > 0 && (
              <div className="dash-hero-bar">
                <ProportionBar
                  segments={currentStageSegments}
                  label={`Time per stage in ${state.currentLoopId}`}
                />
                <div className="muted" style={{ fontSize: '0.72rem', marginTop: 6 }}>
                  Time spent per stage in this loop
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {state && (
        <div className="stat-grid" style={{ marginBottom: 'var(--space-5)' }}>
          <div className="stat stat-accent">
            <span className="stat-label">Total spend</span>
            <span className="stat-value">${totals.allLoopsCost.toFixed(2)}</span>
            <span className="stat-sub">across {totals.loops.length || 1} loop{totals.loops.length === 1 ? '' : 's'}</span>
          </div>
          <div className="stat">
            <span className="stat-label">Loop elapsed</span>
            <span className="stat-value">{formatDuration(totals.currentElapsed)}</span>
            <span className="stat-sub">including time at gates</span>
          </div>
          <div className="stat">
            <span className="stat-label">Review turnaround</span>
            <span className="stat-value">{formatDuration(totals.turnaround)}</span>
            <span className="stat-sub">median wait for you</span>
          </div>
          <div className={`stat${totals.rejections > 0 ? ' stat-warn' : ''}`}>
            <span className="stat-label">Rejections</span>
            <span className="stat-value">{totals.rejections}</span>
            <span className="stat-sub">redone after review</span>
          </div>
          {totals.loops.length > 1 && (
            <div className="stat">
              <span className="stat-label">Cost per loop</span>
              <Sparkline
                values={totals.loops.map((l) => l.costUsd)}
                width={130}
                height={34}
                color="var(--accent-violet)"
                label={`Cost per loop: ${totals.loops
                  .map((l) => `${l.loopId}${loopTitles[l.loopId] ? ` (${loopTitles[l.loopId]})` : ''} $${l.costUsd.toFixed(2)}`)
                  .join(', ')}`}
              />
              <span className="stat-sub">{totals.loops.length} loops</span>
            </div>
          )}
        </div>
      )}

      <div className="row" style={{ marginBottom: 'var(--space-5)' }}>
        {canStartStage && (
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => runStartStage({})}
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
            onClick={() => runStartStage({ resume: true })}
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
      {startStage.isError && startStage.error instanceof PipelineApiError ? (
        <UsageWarningBanner
          message={startStage.error.message}
          breaches={startStage.error.breaches}
          pending={startStage.isPending}
          onProceed={() => startStage.mutate({ ...lastStartOpts, acknowledgeRisks: true })}
          onCancel={() => startStage.reset()}
          onSchedule={(trigger: ScheduleTrigger) => scheduleStage.mutate(trigger)}
          schedulePending={scheduleStage.isPending}
        />
      ) : (
        startStage.isError && <p className="callout-error">{(startStage.error as Error).message}</p>
      )}
      {scheduleStage.isError && (
        <p className="callout-error">{(scheduleStage.error as Error).message}</p>
      )}
      {hasFailed && !resumable?.resumable && resumable?.reason && (
        <p className="callout-info">Can&apos;t resume: {resumable.reason}</p>
      )}

      {autonomous && (
        <div className="section">
          <AutonomousModeCard projectId={projectId} updatedAt={autonomousUpdatedAt} />
        </div>
      )}

      <RetrySuggestionPanel projectId={projectId} />

      <ScheduledTaskPanel projectId={projectId} />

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

      {state && <SpendSummary state={state} spend={spend} tokenEstimates={tokenEstimates} />}

      <RemotePanel projectId={projectId} />

      <SchedulePanel projectId={projectId} />
      <RetentionPanel projectId={projectId} />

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
                  {h.loopId}
                  {loopTitles[h.loopId] ? ` (${loopTitles[h.loopId]})` : ''}: {h.fromStage ?? '—'} →{' '}
                  <strong style={{ color: 'var(--text-primary)' }}>{h.toStage}</strong>
                </span>
                <StatusBadge status={h.status} />
                <span className="muted">by {h.actor}</span>
              </div>
              {h.note && <div className="muted" style={{ marginTop: 2 }}>{h.note}</div>}
            </div>
          ))}
        </div>
      </div>

      <DeleteProjectPanel
        projectId={projectId}
        projectName={project.name}
        isRunning={state?.currentStatus === 'running'}
      />
    </div>
  );
}
