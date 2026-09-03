import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type IdeationEntry } from '../api/client';
import { MarkdownViewer } from '../components/MarkdownViewer';
import {
  ScheduleChoice,
  type ScheduleMode,
  toScheduleTrigger,
  scheduleIsReady,
  describeStart,
} from '../components/ScheduleChoice';

function SourceBadge({ source }: { source: IdeationEntry['source'] }) {
  const isSuggestion = source === 'suggestion';
  return (
    <span
      className="badge"
      style={
        isSuggestion
          ? { color: 'var(--accent-cyan)', background: 'rgba(34,211,238,0.1)', borderColor: 'rgba(34,211,238,0.25)' }
          : { color: 'var(--accent-violet)', background: 'var(--accent-soft)', borderColor: 'var(--border-accent)' }
      }
    >
      {isSuggestion ? 'From repo scan' : 'You'}
    </span>
  );
}

function StatusPill({ entry }: { entry: IdeationEntry }) {
  if (entry.status === 'consumed') {
    return (
      <span
        className="badge"
        style={{ color: 'var(--status-success)', background: 'var(--status-success-soft)', borderColor: 'rgba(52,211,153,0.25)' }}
      >
        {entry.loopId ?? 'consumed'}
      </span>
    );
  }
  if (entry.status === 'archived') {
    return (
      <span className="badge" style={{ color: 'var(--status-pending)', background: 'var(--status-pending-soft)' }}>
        Archived
      </span>
    );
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
  const [scheduleMode, setScheduleMode] = useState<ScheduleMode>('now');
  const [runAtLocal, setRunAtLocal] = useState('');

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

  const schedule = toScheduleTrigger(scheduleMode, runAtLocal);
  const scheduleReady = scheduleIsReady(scheduleMode, runAtLocal);

  const promote = useMutation({
    mutationFn: () => api.startLoop(projectId, { ideationEntryId: entry.id, autonomous }, { schedule }),
    onSuccess: () => {
      invalidate();
      void queryClient.invalidateQueries({ queryKey: ['projects'] });
      navigate(`/projects/${projectId}`);
    },
  });

  const isPending = entry.status === 'pending';
  const error = save.error ?? remove.error ?? promote.error;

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
 * watcher's post-Implementation/Bug-Fix suggestions sit side by side; promoting
 * one consumes it and starts the next loop at PLANNING.
 */
export function IdeationPage() {
  const { id } = useParams<{ id: string }>();
  const projectId = id!;
  const queryClient = useQueryClient();
  const [showConsumed, setShowConsumed] = useState(false);

  const inboxQuery = useQuery({
    queryKey: ['ideation', projectId],
    queryFn: () => api.getIdeation(projectId),
  });
  const stateQuery = useQuery({ queryKey: ['state', projectId], queryFn: () => api.getState(projectId) });
  const autoAdvance = stateQuery.data?.autoAdvance ?? false;

  const scan = useMutation({
    mutationFn: () => api.scanRepo(projectId),
    onSuccess: () => {
      // The scan runs in the background; give it a moment before refetching.
      setTimeout(() => void queryClient.invalidateQueries({ queryKey: ['ideation', projectId] }), 4000);
    },
  });

  const inbox = inboxQuery.data;
  const entries = inbox?.entries ?? [];
  const pending = entries.filter((e) => e.status === 'pending');
  const consumed = entries.filter((e) => e.status !== 'pending');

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

      <div className="row section">
        <NewIdeaForm projectId={projectId} />
        <button type="button" className="btn btn-ghost" disabled={scan.isPending} onClick={() => scan.mutate()}>
          {scan.isPending ? 'Scanning…' : 'Scan repo for suggestions'}
        </button>
      </div>

      {scan.isError && <p className="callout-error">{(scan.error as Error).message}</p>}
      {scan.data && !scan.data.started && <p className="callout-info">{scan.data.reason}</p>}
      {scan.data?.started && (
        <p className="callout-info">
          Scanning {scan.data.commits} commit(s) — suggestions will appear here shortly.
        </p>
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
            Nothing waiting. Add an idea above, or scan the repo to have Claude propose follow-up work.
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
