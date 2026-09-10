import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type IdeationEntry, type IdeationKind, type LoopModelAlias } from '../api/client';
import {
  useProjectEvents,
  type PipelineEvent,
  type PipelineEventType,
} from '../api/useProjectEvents';
import { MarkdownViewer } from '../components/MarkdownViewer';
import {
  ScheduleChoice,
  type ScheduleMode,
  toScheduleTrigger,
  scheduleIsReady,
  describeStart,
} from '../components/ScheduleChoice';
import { ModelChoice } from '../components/ModelChoice';
import { useModelCatalog } from '../api/useModelCatalog';

// Mirrors RetentionPanel.tsx/SchedulePanel.tsx's identically-named helper —
// there's no shared time-formatting util in this codebase yet, so this is a
// third copy rather than a new import.
function timeAgo(iso: string): string {
  const deltaMs = Date.now() - new Date(iso).getTime();
  const seconds = Math.round(deltaMs / 1000);
  if (seconds < 5) return 'just now';
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return `${days}d ago`;
}

/** Backstop for a dropped SSE stream — NOT the normal completion path,
 *  which is the `*_ready` event. Without it a stream that dies mid-scan would
 *  leave the "running" banner up forever, which is strictly worse than the
 *  blind 4s timer this replaced. Deliberately generous: a full-repo Bug Hunt
 *  legitimately takes minutes, so this must never fire on a healthy run. */
const SCAN_FALLBACK_MS = 10 * 60_000;

/**
 * `bug_hunt_ready`'s payload (backend/src/watcher/bugHuntGenerator.ts's
 * `BugHuntOutcome`, mirrored in backend/src/events/bus.ts). Published on every
 * terminal path of a run that got past the in-flight guard: success
 * (`ok: true` + `count`), empty repo (`ok: true, count: 0, skipped`) and
 * failure (`ok: false, count: 0, error`, capped server-side). Local to this
 * file — it has exactly one consumer.
 */
interface BugHuntEventData {
  ok: boolean;
  count: number;
  costUsd?: number;
  headSha?: string;
  skipped?: 'no-commits';
  error?: string;
}

/**
 * `suggestions_ready`'s payload (backend/src/watcher/suggestionGenerator.ts's
 * single publish site). Note the asymmetry with `BugHuntEventData`: there is
 * no `ok` and no failure event at all — a failed suggestion scan publishes
 * nothing — so receiving this event is unconditionally a success.
 */
interface SuggestionScanEventData {
  count: number;
  costUsd?: number;
  headSha?: string;
}

/**
 * The completion state machine for one background scan, shared by the Bug Hunt
 * and the commit-delta suggestion scan so the two can't drift.
 *
 * Both mutations resolve on the route's 202 — after one HTTP round trip, not
 * after the scan — so `mutation.isPending` says nothing about whether the scan
 * is still running. The SSE `*_ready` event is the only honest completion
 * signal; this hook owns nothing but the local banner state, since cache
 * invalidation is handled centrally in `useProjectEvents`.
 */
function useScanProgress<T>(
  events: PipelineEvent[],
  eventType: PipelineEventType,
  onFallbackExpiry: () => void,
): { running: boolean; outcome: T | undefined; start: () => void; abandon: () => void } {
  const [running, setRunning] = useState(false);
  const [outcome, setOutcome] = useState<T | undefined>(undefined);
  // `ts` of the last event of this type already consumed. This guard is
  // mandatory: `events` is a NEW array on every event and `text`/`tool_use`
  // churn constantly during a running stage, so without it the effect below
  // would call setState on every unrelated event and loop.
  const lastEventTs = useRef<string | null>(null);
  const fallbackTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Kept in a ref so an inline arrow from the caller doesn't re-arm anything.
  const onExpiry = useRef(onFallbackExpiry);
  useEffect(() => {
    onExpiry.current = onFallbackExpiry;
  });

  const clearFallback = useCallback(() => {
    if (fallbackTimer.current !== null) {
      clearTimeout(fallbackTimer.current);
      fallbackTimer.current = null;
    }
  }, []);

  /** The route accepted the run (202) — show "running" and arm the backstop. */
  const start = useCallback(() => {
    setOutcome(undefined);
    setRunning(true);
    clearFallback();
    fallbackTimer.current = setTimeout(() => {
      fallbackTimer.current = null;
      setRunning(false);
      onExpiry.current();
    }, SCAN_FALLBACK_MS);
  }, [clearFallback]);

  /** The run never started (409/503, or a 200 "nothing to scan") — no event
   *  is coming, so drop straight back to idle. */
  const abandon = useCallback(() => {
    clearFallback();
    setRunning(false);
  }, [clearFallback]);

  useEffect(() => {
    const latest = [...events].reverse().find((e) => e.type === eventType);
    if (!latest || latest.ts === lastEventTs.current) return;
    lastEventTs.current = latest.ts;
    clearFallback();
    setRunning(false);
    setOutcome(latest.data as T);
  }, [events, eventType, clearFallback]);

  // Unmount: a pending backstop must not outlive the page.
  useEffect(() => clearFallback, [clearFallback]);

  return { running, outcome, start, abandon };
}

function SourceBadge({ source }: { source: IdeationEntry['source'] }) {
  if (source === 'suggestion') {
    return <span className="badge badge-cyan">From repo scan</span>;
  }
  if (source === 'bug_hunt') {
    return <span className="badge badge-cyan">Found by Bug Hunt</span>;
  }
  // source === 'human' — same label regardless of kind (feature or bug).
  return <span className="badge badge-violet">You</span>;
}

function StatusPill({ entry }: { entry: IdeationEntry }) {
  if (entry.status === 'consumed') {
    return <span className="badge badge-success">{entry.loopId ?? 'consumed'}</span>;
  }
  if (entry.status === 'archived') {
    return <span className="badge badge-neutral">Archived</span>;
  }
  return null;
}

function NewIdeaForm({ projectId }: { projectId: string }) {
  const queryClient = useQueryClient();
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [open, setOpen] = useState(false);

  const create = useMutation({
    mutationFn: () => api.createIdeationEntry(projectId, { title, body }),
    onSuccess: () => {
      setTitle('');
      setBody('');
      setOpen(false);
      void queryClient.invalidateQueries({ queryKey: ['ideation', projectId] });
    },
  });

  if (!open) {
    return (
      <button type="button" className="btn btn-primary" onClick={() => setOpen(true)}>
        + New idea
      </button>
    );
  }

  return (
    <form
      className="card stack"
      onSubmit={(e) => {
        e.preventDefault();
        create.mutate();
      }}
    >
      <h3 style={{ margin: 0 }}>New idea</h3>
      <label className="field">
        <span className="field-label">Title</span>
        <input required value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Add a settings screen" />
      </label>
      <label className="field">
        <span className="field-label">Idea (Markdown)</span>
        <textarea
          required
          rows={6}
          value={body}
          onChange={(e) => setBody(e.target.value)}
          placeholder="What should the next loop build, and why?"
        />
      </label>
      <div className="row">
        <button type="submit" className="btn btn-primary" disabled={create.isPending}>
          {create.isPending ? 'Saving…' : 'Add to inbox'}
        </button>
        <button type="button" className="btn btn-ghost" onClick={() => setOpen(false)}>
          Cancel
        </button>
      </div>
      {create.isError && <p className="callout-error">{(create.error as Error).message}</p>}
    </form>
  );
}

/**
 * Bug Fix Mode's human-authored entry point — a fixed title/description/trigger
 * shape (mirrors `POST /:id/ideation/bugs`) instead of `NewIdeaForm`'s
 * free-form Markdown. Both write into the same ideation inbox; only `kind`
 * and the body shape differ.
 */
function NewBugForm({ projectId }: { projectId: string }) {
  const queryClient = useQueryClient();
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [trigger, setTrigger] = useState('');
  const [open, setOpen] = useState(false);

  const create = useMutation({
    mutationFn: () => api.createBugReport(projectId, { title, description, trigger }),
    onSuccess: () => {
      setTitle('');
      setDescription('');
      setTrigger('');
      setOpen(false);
      void queryClient.invalidateQueries({ queryKey: ['ideation', projectId] });
    },
  });

  if (!open) {
    return (
      <button type="button" className="btn btn-primary" onClick={() => setOpen(true)}>
        + Report a bug
      </button>
    );
  }

  return (
    <form
      className="card stack"
      onSubmit={(e) => {
        e.preventDefault();
        create.mutate();
      }}
    >
      <h3 style={{ margin: 0 }}>New bug report</h3>
      <label className="field">
        <span className="field-label">Title</span>
        <input
          required
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Export button does nothing on Safari"
        />
      </label>
      <label className="field">
        <span className="field-label">What&apos;s the bug?</span>
        <textarea
          required
          rows={5}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="What happens, and what should happen instead?"
        />
      </label>
      <label className="field">
        <span className="field-label">What triggered it?</span>
        <textarea
          required
          rows={5}
          value={trigger}
          onChange={(e) => setTrigger(e.target.value)}
          placeholder="Steps to reproduce, or what you were doing right before it happened"
        />
      </label>
      <div className="row">
        <button type="submit" className="btn btn-primary" disabled={create.isPending}>
          {create.isPending ? 'Saving…' : 'Add to inbox'}
        </button>
        <button type="button" className="btn btn-ghost" onClick={() => setOpen(false)}>
          Cancel
        </button>
      </div>
      {create.isError && <p className="callout-error">{(create.error as Error).message}</p>}
    </form>
  );
}

function EntryCard({
  projectId,
  entry,
  canStartLoop,
  blockedReason,
  autoAdvance,
}: {
  projectId: string;
  entry: IdeationEntry;
  canStartLoop: boolean;
  blockedReason?: string;
  autoAdvance: boolean;
}) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(entry.title);
  const [body, setBody] = useState(entry.body);
  const [autonomous, setAutonomous] = useState(false);
  const [model, setModel] = useState<LoopModelAlias>('inherit');
  const [scheduleMode, setScheduleMode] = useState<ScheduleMode>('now');
  const [runAtLocal, setRunAtLocal] = useState('');
  // Called per card, but React Query dedupes on the shared key — one fetch for
  // the whole inbox, and no polling (see useModelCatalog).
  const modelCatalog = useModelCatalog();

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['ideation', projectId] });
    void queryClient.invalidateQueries({ queryKey: ['state', projectId] });
  };

  const save = useMutation({
    mutationFn: () => api.updateIdeationEntry(projectId, entry.id, { title, body }),
    onSuccess: () => {
      setEditing(false);
      invalidate();
    },
  });

  const remove = useMutation({
    mutationFn: () => api.deleteIdeationEntry(projectId, entry.id),
    onSuccess: invalidate,
  });

  const archive = useMutation({
    mutationFn: () => api.updateIdeationEntry(projectId, entry.id, { status: 'archived' }),
    onSuccess: invalidate,
  });

  const restore = useMutation({
    mutationFn: () => api.updateIdeationEntry(projectId, entry.id, { status: 'pending' }),
    onSuccess: invalidate,
  });

  const schedule = toScheduleTrigger(scheduleMode, runAtLocal);
  const scheduleReady = scheduleIsReady(scheduleMode, runAtLocal);

  const promote = useMutation({
    mutationFn: () => api.startLoop(projectId, { ideationEntryId: entry.id, autonomous, model }, { schedule }),
    onSuccess: () => {
      invalidate();
      void queryClient.invalidateQueries({ queryKey: ['projects'] });
      navigate(`/projects/${projectId}`);
    },
  });

  const isPending = entry.status === 'pending';
  const isArchived = entry.status === 'archived';
  const error = save.error ?? remove.error ?? promote.error ?? archive.error ?? restore.error;

  return (
    <div className="card stack" style={{ gap: 'var(--space-3)' }}>
      <div className="spread" style={{ alignItems: 'flex-start', gap: 'var(--space-3)' }}>
        <div style={{ minWidth: 0 }}>
          {editing ? (
            <input value={title} onChange={(e) => setTitle(e.target.value)} />
          ) : (
            <h3 style={{ margin: 0 }}>{entry.title}</h3>
          )}
          <div className="row" style={{ gap: 8, marginTop: 6 }}>
            <SourceBadge source={entry.source} />
            <StatusPill entry={entry} />
            <span className="muted mono" style={{ fontSize: '0.72rem' }}>
              {entry.id} · {new Date(entry.createdAt).toLocaleDateString()}
            </span>
          </div>
        </div>
        {isPending && (
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={!canStartLoop || promote.isPending || !scheduleReady}
            title={
              canStartLoop
                ? schedule
                  ? 'Create this loop now and defer Planning to the chosen time'
                  : autoAdvance
                    ? 'Start the next loop from this idea — Planning begins immediately'
                    : 'Start the next loop from this idea'
                : blockedReason
            }
            onClick={() => promote.mutate()}
          >
            {promote.isPending
              ? schedule
                ? 'Scheduling…'
                : 'Starting…'
              : schedule
                ? 'Schedule loop →'
                : autoAdvance
                  ? 'Start loop & plan →'
                  : 'Start loop →'}
          </button>
        )}
      </div>

      {isPending && !editing && (
        <>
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
            disabled={promote.isPending}
            catalog={modelCatalog}
          />
          <ScheduleChoice
            label="When to start Planning"
            mode={scheduleMode}
            runAtLocal={runAtLocal}
            onMode={setScheduleMode}
            onRunAt={setRunAtLocal}
            disabled={promote.isPending}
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
        </>
      )}

      {editing ? (
        <>
          <textarea rows={8} value={body} onChange={(e) => setBody(e.target.value)} />
          <div className="row">
            <button type="button" className="btn btn-primary btn-sm" disabled={save.isPending} onClick={() => save.mutate()}>
              {save.isPending ? 'Saving…' : 'Save'}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => {
                setTitle(entry.title);
                setBody(entry.body);
                setEditing(false);
              }}
            >
              Cancel
            </button>
          </div>
        </>
      ) : (
        <MarkdownViewer markdown={entry.body} />
      )}

      {isPending && !editing && (
        <div className="row">
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEditing(true)}>
            Edit
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={archive.isPending}
            title="Remove from the pending list without deleting it — for ideas whose work already landed another way"
            onClick={() => archive.mutate()}
          >
            {archive.isPending ? 'Archiving…' : 'Archive'}
          </button>
          <button type="button" className="btn btn-ghost btn-sm" disabled={remove.isPending} onClick={() => remove.mutate()}>
            {remove.isPending ? 'Deleting…' : 'Delete'}
          </button>
        </div>
      )}

      {isArchived && !editing && (
        <div className="row">
          <button type="button" className="btn btn-ghost btn-sm" disabled={restore.isPending} onClick={() => restore.mutate()}>
            {restore.isPending ? 'Restoring…' : 'Restore to pending'}
          </button>
          <button type="button" className="btn btn-ghost btn-sm" disabled={remove.isPending} onClick={() => remove.mutate()}>
            {remove.isPending ? 'Deleting…' : 'Delete'}
          </button>
        </div>
      )}

      {error && <p className="callout-error">{(error as Error).message}</p>}
    </div>
  );
}

/**
 * The ideation inbox — where each loop begins. Human-authored ideas and the repo
 * watcher's post-Implementation/Bug-Fix suggestions sit side by side, split into
 * a Features tab and a Bugs tab; promoting an entry (from either tab — `EntryCard`
 * is reused unmodified) consumes it and starts the next loop at PLANNING. There is
 * no separate "quick fix" stage: a promoted bug report goes through the exact same
 * full pipeline loop as a feature.
 */
export function IdeationPage() {
  const { id } = useParams<{ id: string }>();
  const projectId = id!;
  // This page is the only one with Bug Hunt UI and had no SSE subscription at
  // all. Cache invalidation stays centralised in the hook — the buffered
  // `events` array is used here purely to drive local banner state.
  const { events } = useProjectEvents(projectId);
  const queryClient = useQueryClient();
  const [showConsumed, setShowConsumed] = useState(false);
  const [kindTab, setKindTab] = useState<IdeationKind>('feature');

  const inboxQuery = useQuery({
    queryKey: ['ideation', projectId],
    queryFn: () => api.getIdeation(projectId),
  });
  const stateQuery = useQuery({ queryKey: ['state', projectId], queryFn: () => api.getState(projectId) });
  const autoAdvance = stateQuery.data?.autoAdvance ?? false;

  // Completion is driven by SSE, not by a guessed delay. The fallback callbacks
  // below run ONLY when the stream dropped and no `*_ready` event ever arrived,
  // so they have to refetch what the event handler would otherwise have
  // invalidated centrally.
  const suggestionScan = useScanProgress<SuggestionScanEventData>(events, 'suggestions_ready', () => {
    void queryClient.invalidateQueries({ queryKey: ['ideation', projectId] });
  });
  const hunt = useScanProgress<BugHuntEventData>(events, 'bug_hunt_ready', () => {
    void queryClient.invalidateQueries({ queryKey: ['ideation', projectId] });
    void queryClient.invalidateQueries({ queryKey: ['bugHuntLast', projectId] });
  });

  const scan = useMutation({
    mutationFn: () => api.scanRepo(projectId),
    // Armed in onMutate (before the request), NOT in onSuccess: the scan's
    // `*_ready` event travels on an already-open SSE connection and can
    // legitimately land before the POST's own response is parsed. Arming
    // afterwards would then re-show "running" for a run that had already
    // reported in, with no second event coming to clear it — the banner would
    // sit there until the 10-minute backstop.
    onMutate: () => suggestionScan.start(),
    // A 200 with `started: false` ("nothing new to scan") never runs a scan and
    // therefore never publishes an event, so stand the banner back down.
    onSuccess: (result) => {
      if (!result.started) suggestionScan.abandon();
    },
    onError: () => suggestionScan.abandon(),
  });

  const bugHuntLastQuery = useQuery({
    queryKey: ['bugHuntLast', projectId],
    queryFn: () => api.getLastBugHunt(projectId),
  });

  const bugHunt = useMutation({
    mutationFn: () => api.startBugHunt(projectId),
    // Armed before the request, for the same reason as `scan` above — a fast
    // failure can publish `bug_hunt_ready` before this POST's 202 is parsed.
    // The 202 only means the run was accepted; `bug_hunt_ready` says it ended.
    onMutate: () => hunt.start(),
    // 409 (already running) / 503 (no generator) — the run never started, so
    // no event is coming for this click.
    onError: () => hunt.abandon(),
  });

  const inbox = inboxQuery.data;
  const entries = inbox?.entries ?? [];
  const kindEntries = entries.filter((e) => e.kind === kindTab);
  const pending = kindEntries.filter((e) => e.status === 'pending');
  const consumed = kindEntries.filter((e) => e.status !== 'pending');
  const lastHunt = bugHuntLastQuery.data;

  return (
    <div className="page-narrow">
      <Link to={`/projects/${projectId}`} className="back-link">
        &larr; Back to project
      </Link>

      <div className="page-header">
        <div>
          <h1>Ideation</h1>
          <p style={{ marginTop: 4 }}>
            Where each loop starts. Promote one entry to kick off Planning — the repo watcher adds its own
            suggestions here after every Implementation and Bug Fix.
          </p>
        </div>
      </div>

      <div className="row section" style={{ gap: 8 }}>
        <button
          type="button"
          className={`btn btn-sm ${kindTab === 'feature' ? 'btn-primary' : 'btn-ghost'}`}
          onClick={() => setKindTab('feature')}
        >
          Features
        </button>
        <button
          type="button"
          className={`btn btn-sm ${kindTab === 'bug' ? 'btn-primary' : 'btn-ghost'}`}
          onClick={() => setKindTab('bug')}
        >
          Bugs
        </button>
      </div>

      {kindTab === 'feature' ? (
        <>
          <div className="row section">
            <NewIdeaForm projectId={projectId} />
            <button
              type="button"
              className="btn btn-ghost"
              disabled={scan.isPending || suggestionScan.running}
              onClick={() => scan.mutate()}
            >
              {scan.isPending || suggestionScan.running ? 'Scanning…' : 'Scan repo for suggestions'}
            </button>
          </div>

          {scan.isError && <p className="callout-error">{(scan.error as Error).message}</p>}
          {scan.data && !scan.data.started && <p className="callout-info">{scan.data.reason}</p>}
          {suggestionScan.running && (
            <p className="callout-info">
              {scan.data?.commits !== undefined
                ? `Scanning ${scan.data.commits} commit(s) — this runs in the background.`
                : 'Repo scan running — this runs in the background.'}
            </p>
          )}
          {!suggestionScan.running && suggestionScan.outcome && (
            <p className="callout-info">
              Repo scan finished —{' '}
              {suggestionScan.outcome.count === 0
                ? 'no new suggestions'
                : `${suggestionScan.outcome.count} suggestion${suggestionScan.outcome.count === 1 ? '' : 's'} added`}
              .
            </p>
          )}
        </>
      ) : (
        <>
          <div className="row section">
            <NewBugForm projectId={projectId} />
            <button
              type="button"
              className="btn btn-ghost"
              // Tracks the SCAN (the SSE-backed `hunting` flag), not the POST:
              // the mutation resolves on the 202, seconds into a minutes-long run.
              disabled={bugHunt.isPending || hunt.running}
              onClick={() => bugHunt.mutate()}
            >
              {bugHunt.isPending || hunt.running ? 'Scanning…' : 'Bug Hunt'}
            </button>
          </div>

          <p className="field-hint section">
            Bug reports live separately from feature ideas. Bug Hunt is an on-demand full-repo scan, distinct from
            the automatic scan that runs after every Implementation and Bug Fix.{' '}
            <Link to="/help#bug-reports" className="help-link">Learn more →</Link>
          </p>

          {/* A refused start (409 already running / 503 no generator) is a
              distinct class from a run that started and then died — the latter
              arrives as `ok: false` on the event below. */}
          {bugHunt.isError && <p className="callout-error">{(bugHunt.error as Error).message}</p>}
          {hunt.running && (
            <p className="callout-info">Bug Hunt running — this reads the whole repo and can take a few minutes.</p>
          )}
          {!hunt.running && hunt.outcome && (
            hunt.outcome.ok ? (
              hunt.outcome.skipped === 'no-commits' ? (
                <p className="callout-info">Nothing to scan — code/ has no commits yet.</p>
              ) : (
                <p className="callout-info">
                  Bug Hunt finished —{' '}
                  {hunt.outcome.count === 0
                    ? 'no new bugs found'
                    : `${hunt.outcome.count} bug${hunt.outcome.count === 1 ? '' : 's'} found`}
                  .
                </p>
              )
            ) : (
              <p className="callout-error">Bug Hunt failed: {hunt.outcome.error ?? 'unknown error'}</p>
            )
          )}
          {lastHunt && (
            <p className="muted" style={{ fontSize: '0.85rem' }}>
              {lastHunt.ok === false
                ? `Last hunt: failed${lastHunt.at ? `, ${timeAgo(lastHunt.at)}` : ''}`
                : `Last hunt: ${lastHunt.bugsFound ?? 0} bug${(lastHunt.bugsFound ?? 0) === 1 ? '' : 's'} found${
                    lastHunt.at ? `, ${timeAgo(lastHunt.at)}` : ''
                  }`}
            </p>
          )}
        </>
      )}

      {inbox && !inbox.canStartLoop && (
        <p className="callout-info section">
          {inbox.blockedReason} Finish it before promoting another idea.
        </p>
      )}

      {inboxQuery.isLoading && (
        <div className="stack section">
          {[0, 1].map((i) => (
            <div key={i} className="skeleton loading-line" style={{ height: 120, width: '100%' }} />
          ))}
        </div>
      )}
      {inboxQuery.isError && <p className="callout-error">{(inboxQuery.error as Error).message}</p>}

      <div className="section">
        <div className="section-title">Pending ({pending.length})</div>
        {pending.length === 0 && !inboxQuery.isLoading && (
          <p className="muted">
            {kindTab === 'feature'
              ? 'Nothing waiting. Add an idea above, or scan the repo to have Claude propose follow-up work.'
              : 'Nothing waiting. Report a bug above, or run a Bug Hunt to have Claude look for issues.'}
          </p>
        )}
        <div className="stack">
          {pending.map((entry) => (
            <EntryCard
              key={entry.id}
              projectId={projectId}
              entry={entry}
              canStartLoop={inbox?.canStartLoop ?? false}
              blockedReason={inbox?.blockedReason}
              autoAdvance={autoAdvance}
            />
          ))}
        </div>
      </div>

      {consumed.length > 0 && (
        <div className="section">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => setShowConsumed((v) => !v)}
            style={{ marginBottom: 'var(--space-3)' }}
          >
            {showConsumed ? 'Hide' : 'Show'} past ideas ({consumed.length})
          </button>
          {showConsumed && (
            <div className="stack">
              {consumed.map((entry) => (
                <EntryCard
                  key={entry.id}
                  projectId={projectId}
                  entry={entry}
                  canStartLoop={false}
                  blockedReason={inbox?.blockedReason}
                  autoAdvance={autoAdvance}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
