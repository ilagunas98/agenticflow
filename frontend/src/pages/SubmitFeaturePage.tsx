import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, PipelineApiError, type LoopModelAlias, type ProjectSummary, type ScheduleTrigger } from '../api/client';
import { UsageWarningBanner } from '../components/UsageWarningBanner';
import {
  ScheduleChoice,
  type ScheduleMode,
  toScheduleTrigger,
  scheduleIsReady,
  describeStart,
} from '../components/ScheduleChoice';
import { ModelChoice } from '../components/ModelChoice';
import { useModelCatalog } from '../api/useModelCatalog';

function statusLabel(p: ProjectSummary): { text: string; tone: 'ready' | 'busy' | 'attention' } {
  if (p.hasFailed) return { text: 'Needs attention', tone: 'attention' };
  if (p.awaitingReview) return { text: 'Waiting on your review', tone: 'attention' };
  if (p.isRunning) return { text: `Building · ${p.currentStage.replace(/_/g, ' ').toLowerCase()}`, tone: 'busy' };
  if (p.canStartLoop) return { text: p.currentLoop > 0 ? 'Idle — ready for work' : 'New — ready for work', tone: 'ready' };
  return { text: `Mid-loop · ${p.currentStage.replace(/_/g, ' ').toLowerCase()}`, tone: 'busy' };
}

const TONE_CLASS: Record<'ready' | 'busy' | 'attention', string> = {
  ready: 'badge-success',
  busy: 'badge-violet',
  attention: 'badge-warn',
};

/** Preselect the only sensible choice rather than making them click it. */
function defaultProjectId(projects: ProjectSummary[]): string {
  const ready = projects.filter((p) => p.canStartLoop);
  if (ready.length === 1) return ready[0]!.id;
  if (projects.length === 1) return projects[0]!.id;
  return '';
}

function ProjectOption({
  project,
  selected,
  onSelect,
}: {
  project: ProjectSummary;
  selected: boolean;
  onSelect: () => void;
}) {
  const status = statusLabel(project);
  return (
    <button
      type="button"
      onClick={onSelect}
      className="card card-tight"
      style={{
        textAlign: 'left',
        width: '100%',
        cursor: 'pointer',
        borderColor: selected ? 'var(--accent)' : 'var(--border)',
        boxShadow: selected ? 'var(--shadow-glow)' : 'none',
        background: selected ? 'var(--bg-surface-hover)' : 'var(--bg-surface)',
      }}
    >
      <div className="spread" style={{ alignItems: 'flex-start', gap: 'var(--space-3)' }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontWeight: 600, color: 'var(--text-primary)' }}>{project.name}</div>
          <div className="muted" style={{ fontSize: '0.78rem', marginTop: 2 }}>
            {project.description}
          </div>
        </div>
        <span className={`badge ${TONE_CLASS[status.tone]}`}>{status.text}</span>
      </div>
    </button>
  );
}

/**
 * "I have an idea — build it." One screen: pick a project, describe the feature,
 * and either start the pipeline on it immediately or drop it in that project's
 * ideation inbox for later. Exists because the per-project ideation inbox is the
 * right home for an idea but the wrong front door for a passing thought.
 */
export function SubmitFeaturePage() {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const projectsQuery = useQuery({
    queryKey: ['projects'],
    queryFn: api.listProjects,
    refetchInterval: 5000,
  });
  // Deliberately unpolled, unlike projectsQuery above — see useModelCatalog.
  const modelCatalog = useModelCatalog();

  const [mode, setMode] = useState<'feature' | 'bug'>('feature');
  const [pickedId, setPickedId] = useState(searchParams.get('project') ?? '');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [bugDescription, setBugDescription] = useState('');
  const [bugTrigger, setBugTrigger] = useState('');
  const [autonomous, setAutonomous] = useState(false);
  const [model, setModel] = useState<LoopModelAlias>('inherit');
  const [scheduleMode, setScheduleMode] = useState<ScheduleMode>('now');
  const [runAtLocal, setRunAtLocal] = useState('');

  const projects = projectsQuery.data ?? [];
  // Derived rather than an effect: the list refetches every 5s, so a
  // setState-on-render-of-new-data effect would fight the user's own choice.
  const projectId = pickedId || defaultProjectId(projects);
  const selected = projects.find((p) => p.id === projectId);

  const invalidate = (id: string) => {
    void queryClient.invalidateQueries({ queryKey: ['projects'] });
    void queryClient.invalidateQueries({ queryKey: ['ideation', id] });
    void queryClient.invalidateQueries({ queryKey: ['state', id] });
  };

  const build = useMutation({
    mutationFn: (opts: { acknowledgeRisks?: boolean; schedule?: ScheduleTrigger } = {}) =>
      api.startLoop(projectId, { title, ideaMarkdown: body, autonomous, model }, opts),
    onSuccess: () => {
      invalidate(projectId);
      navigate(`/projects/${projectId}`);
    },
  });

  const queue = useMutation({
    mutationFn: () => api.createIdeationEntry(projectId, { title, body }),
    onSuccess: () => {
      invalidate(projectId);
      navigate(`/projects/${projectId}/ideation`);
    },
  });

  /**
   * Bug mode's only send action — no "Fix it now" equivalent to features'
   * "Build it now". Per the approved plan, bug reports default to inbox-only
   * (no immediate loop start); a symmetric "Fix it now" is an explicitly
   * open question in that plan, not yet resolved, so this implements the
   * stated default rather than guessing at the alternative.
   */
  const queueBug = useMutation({
    mutationFn: () => api.createBugReport(projectId, { title, description: bugDescription, trigger: bugTrigger }),
    onSuccess: () => {
      invalidate(projectId);
      navigate(`/projects/${projectId}/ideation`);
    },
  });

  const busy = build.isPending || queue.isPending || queueBug.isPending;
  const complete =
    mode === 'feature'
      ? Boolean(projectId && title.trim() && body.trim())
      : Boolean(projectId && title.trim() && bugDescription.trim() && bugTrigger.trim());
  const error = mode === 'feature' ? (build.error ?? queue.error) : queueBug.error;

  const schedule = toScheduleTrigger(scheduleMode, runAtLocal);
  const scheduleReady = scheduleIsReady(scheduleMode, runAtLocal);

  return (
    <div className="page-narrow">
      <Link to="/" className="back-link">
        &larr; All projects
      </Link>

      <div className="page-header">
        <div>
          <h1>{mode === 'feature' ? 'Submit a feature' : 'Report a bug'}</h1>
          <p style={{ marginTop: 4 }}>
            {mode === 'feature'
              ? 'Describe what you want built and send it down the pipeline — planning, agent design, implementation and bug fix, with your review at each gate.'
              : 'Describe what went wrong. Bug reports land in the project’s ideation inbox alongside feature ideas — promoting one later sends it through the exact same pipeline.'}
          </p>
        </div>
      </div>

      <div className="row section" style={{ gap: 8 }}>
        <button
          type="button"
          className={`btn btn-sm ${mode === 'feature' ? 'btn-primary' : 'btn-ghost'}`}
          onClick={() => setMode('feature')}
        >
          Feature
        </button>
        <button
          type="button"
          className={`btn btn-sm ${mode === 'bug' ? 'btn-primary' : 'btn-ghost'}`}
          onClick={() => setMode('bug')}
        >
          Bug
        </button>
      </div>

      {projectsQuery.isLoading && <div className="skeleton loading-line" style={{ height: 80 }} />}
      {projectsQuery.isError && <p className="callout-error">{(projectsQuery.error as Error).message}</p>}
      {!projectsQuery.isLoading && projects.length === 0 && (
        <p className="muted">
          No projects yet — <Link to="/">create one first</Link>.
        </p>
      )}

      {projects.length > 0 && (
        <>
          <div className="section">
            <div className="section-title">1 · Which project?</div>
            <div className="stack" style={{ gap: 'var(--space-2)' }}>
              {projects.map((p) => (
                <ProjectOption
                  key={p.id}
                  project={p}
                  selected={p.id === projectId}
                  onSelect={() => setPickedId(p.id)}
                />
              ))}
            </div>
          </div>

          {mode === 'feature' ? (
            <div className="section">
              <div className="section-title">2 · What should it do?</div>
              <div className="card stack">
                <label className="field">
                  <span className="field-label">Feature</span>
                  <input
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    placeholder="Export the todo list as CSV"
                  />
                </label>
                <label className="field">
                  <span className="field-label">Details (Markdown)</span>
                  <textarea
                    rows={10}
                    value={body}
                    onChange={(e) => setBody(e.target.value)}
                    placeholder={
                      'What should it do, and what would "done" look like?\n\n' +
                      'The Planning stage reads this and the existing code, then writes a plan you review — ' +
                      'so aim for intent and constraints rather than implementation detail.'
                    }
                  />
                </label>
              </div>
            </div>
          ) : (
            <div className="section">
              <div className="section-title">2 · What&apos;s the bug?</div>
              <div className="card stack">
                <label className="field">
                  <span className="field-label">Title</span>
                  <input
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    placeholder="Export button does nothing on Safari"
                  />
                </label>
                <label className="field">
                  <span className="field-label">What&apos;s the bug?</span>
                  <textarea
                    rows={6}
                    value={bugDescription}
                    onChange={(e) => setBugDescription(e.target.value)}
                    placeholder="What happens, and what should happen instead?"
                  />
                </label>
                <label className="field">
                  <span className="field-label">What triggered it?</span>
                  <textarea
                    rows={6}
                    value={bugTrigger}
                    onChange={(e) => setBugTrigger(e.target.value)}
                    placeholder="Steps to reproduce, or what you were doing right before it happened"
                  />
                </label>
              </div>
            </div>
          )}

          <div className="section">
            <div className="section-title">3 · Send it</div>
            <div className="card stack">
              {mode === 'feature' ? (
                <>
                  {selected && !selected.canStartLoop && (
                    // Backend would 409 a second concurrent loop, so don't offer it.
                    <p className="callout-info" style={{ margin: 0 }}>
                      <strong>{selected.name}</strong> is mid-loop ({selected.currentStage.replace(/_/g, ' ').toLowerCase()}
                      ), so it can&apos;t start another right now. You can still queue this for when it frees up.
                    </p>
                  )}
                  <label className="checkbox-pill" style={{ alignSelf: 'flex-start' }}>
                    <input type="checkbox" checked={autonomous} onChange={(e) => setAutonomous(e.target.checked)} />
                    Autonomous mode
                  </label>
                  <p className="field-hint" style={{ margin: 0 }}>
                    Approves every review gate automatically; only pauses if plan usage is high. Ends in a pull request
                    instead of a review queue. <Link to="/help#autonomous-mode" className="help-link">Learn more →</Link>
                  </p>
                  <ModelChoice
                    label="Model for this loop"
                    value={model}
                    onChange={setModel}
                    disabled={busy}
                    catalog={modelCatalog}
                  />
                  <ScheduleChoice
                    label="When to start Planning"
                    mode={scheduleMode}
                    runAtLocal={runAtLocal}
                    onMode={setScheduleMode}
                    onRunAt={setRunAtLocal}
                    disabled={busy}
                  />
                  {schedule ? (
                    <p className="callout-info" style={{ margin: 0 }}>
                      This will start Planning {describeStart(scheduleMode, runAtLocal)} instead of immediately. The
                      loop is created now — only the start of Planning is deferred.{' '}
                      <Link to="/help#scheduling" className="help-link">Learn more →</Link>
                    </p>
                  ) : null}
                  {!scheduleReady && (
                    <p className="callout-warn" style={{ margin: 0 }}>
                      Pick a time in the future to schedule this decision.
                    </p>
                  )}
                  <div className="row">
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={!complete || busy || !selected?.canStartLoop || !scheduleReady}
                      onClick={() => build.mutate({ schedule })}
                      title={
                        selected?.canStartLoop
                          ? schedule
                            ? 'Create this loop now and defer Planning to the chosen time'
                            : 'Start the pipeline on this feature now'
                          : 'This project already has a loop in flight'
                      }
                    >
                      {build.isPending ? (schedule ? 'Scheduling…' : 'Starting…') : schedule ? 'Schedule build →' : 'Build it now →'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost"
                      disabled={!complete || busy}
                      onClick={() => queue.mutate()}
                    >
                      {queue.isPending ? 'Saving…' : 'Queue in inbox'}
                    </button>
                  </div>
                  <p className="field-hint" style={{ margin: 0 }}>
                    <strong>Build it now</strong> starts a loop immediately (or at the time you schedule).{' '}
                    <strong>Queue in inbox</strong> parks it in the project&apos;s ideation inbox to promote whenever you
                    like.
                  </p>
                  {build.isError && build.error instanceof PipelineApiError ? (
                    <UsageWarningBanner
                      message={build.error.message}
                      breaches={build.error.breaches}
                      pending={build.isPending}
                      onProceed={() => build.mutate({ acknowledgeRisks: true, schedule })}
                      onCancel={() => build.reset()}
                      onSchedule={(trigger) => build.mutate({ schedule: trigger })}
                      schedulePending={build.isPending}
                    />
                  ) : (
                    error && <p className="callout-error">{(error as Error).message}</p>
                  )}
                </>
              ) : (
                <>
                  <div className="row">
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={!complete || busy}
                      onClick={() => queueBug.mutate()}
                    >
                      {queueBug.isPending ? 'Saving…' : 'Add to bug inbox'}
                    </button>
                  </div>
                  <p className="field-hint" style={{ margin: 0 }}>
                    Bug reports always land in the project&apos;s ideation inbox first — there&apos;s no immediate
                    &ldquo;fix it now&rdquo; equivalent to a feature&apos;s <strong>Build it now</strong>. Promote it
                    from the <Link to={`/projects/${projectId}/ideation`}>Bugs tab</Link> when you&apos;re ready to
                    send it through the pipeline.{' '}
                    <Link to="/help#bug-reports" className="help-link">Learn more →</Link>
                  </p>
                  {error && <p className="callout-error">{(error as Error).message}</p>}
                </>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
