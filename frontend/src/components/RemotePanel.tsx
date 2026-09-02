import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, RemoteApiError, type GitRemoteConfig, type RemoteInfo, type SetRemoteInput } from '../api/client';

function shortSha(sha?: string): string {
  return sha ? sha.slice(0, 7) : '—';
}

/** Coarse relative time — this panel only ever shows fairly recent pushes. */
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

/**
 * Shared by the "Connect a git remote" (unconfigured) and "Edit" (configured)
 * flows — same fields either way. `tokenEnvVar` is always a variable *name*;
 * this form never collects or sends a token value.
 */
function RemoteForm({
  initial,
  onSubmit,
  onCancel,
  pending,
  error,
  submitLabel,
}: {
  initial?: GitRemoteConfig;
  onSubmit: (input: SetRemoteInput) => void;
  onCancel: () => void;
  pending: boolean;
  error?: Error | null;
  submitLabel: string;
}) {
  const [url, setUrl] = useState(initial?.url ?? '');
  const [branch, setBranch] = useState(initial?.branch ?? '');
  const [remoteName, setRemoteName] = useState(initial?.remoteName ?? '');
  const [autoPush, setAutoPush] = useState(initial?.autoPush ?? false);
  const [tokenEnvVar, setTokenEnvVar] = useState(initial?.tokenEnvVar ?? '');

  return (
    <form
      className="card stack"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit({
          url,
          branch: branch || undefined,
          remoteName: remoteName || undefined,
          autoPush,
          tokenEnvVar: tokenEnvVar || undefined,
        });
      }}
    >
      <label className="field">
        <span className="field-label">Remote URL</span>
        <input
          required
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          placeholder="https://github.com/you/repo.git"
        />
      </label>
      <div className="row" style={{ gap: 12, alignItems: 'flex-start' }}>
        <label className="field" style={{ flex: 1 }}>
          <span className="field-label">Branch</span>
          <input value={branch} onChange={(e) => setBranch(e.target.value)} placeholder="main" />
        </label>
        <label className="field" style={{ flex: 1 }}>
          <span className="field-label">Remote name</span>
          <input value={remoteName} onChange={(e) => setRemoteName(e.target.value)} placeholder="origin" />
        </label>
      </div>
      <label className="field">
        <span className="field-label">Token env var name (not the token itself)</span>
        <input
          value={tokenEnvVar}
          onChange={(e) => setTokenEnvVar(e.target.value)}
          placeholder="e.g. GITHUB_PUSH_TOKEN — the name of a server env var, never a secret value"
        />
        <span className="field-hint">
          The server reads the actual token from its own environment by this name. Never paste a token here.{' '}
          <Link to="/help#tokens" className="help-link">How do I set one up?</Link>
        </span>
      </label>
      <label className="checkbox-pill" style={{ alignSelf: 'flex-start' }}>
        <input type="checkbox" checked={autoPush} onChange={(e) => setAutoPush(e.target.checked)} />
        Auto-push when a loop completes
      </label>
      <div className="row">
        <button type="submit" className="btn btn-primary btn-sm" disabled={pending}>
          {pending ? 'Saving…' : submitLabel}
        </button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onCancel} disabled={pending}>
          Cancel
        </button>
      </div>
      {error && <p className="callout-error">{error.message}</p>}
    </form>
  );
}

function LastPush({ lastPush }: { lastPush: NonNullable<GitRemoteConfig['lastPush']> }) {
  // An interim record mid-retry-sequence: not yet terminal, so it gets its
  // own in-progress styling rather than reading as a final failure.
  if (lastPush.retrying) {
    return (
      <p className="callout-warn" style={{ margin: 0 }}>
        Push attempt {lastPush.attempts ?? 1} failed, retrying: {lastPush.error ?? 'unknown error'}
      </p>
    );
  }
  // A terminal outcome that took more than one attempt says so, whether it
  // eventually succeeded or gave up — the reader should know a retry
  // happened even once the push has settled.
  const attemptsSuffix = lastPush.attempts && lastPush.attempts > 1 ? ` after ${lastPush.attempts} attempts` : '';
  if (!lastPush.ok) {
    return (
      <p className="callout-error" style={{ margin: 0 }}>
        Last push failed{attemptsSuffix} {timeAgo(lastPush.at)}: {lastPush.error ?? 'unknown error'}
      </p>
    );
  }
  // A push that succeeded while moving nothing is the most misleading outcome
  // of all: git exits 0, so rendering it as "Last pushed just now" tells the
  // reader their work reached the remote when the remote never changed. Only
  // an explicit `pushed === false` counts — older records predate the field.
  if (lastPush.pushed === false) {
    return (
      <p className="callout-warn" style={{ margin: 0 }}>
        Nothing published {timeAgo(lastPush.at)} — <span className="mono">{shortSha(lastPush.sha)}</span> was already on
        the remote{lastPush.trigger === 'loop_completed' ? ' (auto-push)' : ''}.
      </p>
    );
  }
  return (
    <span className="muted" style={{ fontSize: '0.8rem' }}>
      Last pushed{attemptsSuffix} {timeAgo(lastPush.at)} · <span className="mono">{shortSha(lastPush.sha)}</span>
      {lastPush.trigger === 'loop_completed' ? ' · auto' : ''}
      {lastPush.committed && (
        <>
          {' · committed '}
          {lastPush.committed.fileCount} change{lastPush.committed.fileCount === 1 ? '' : 's'} as{' '}
          <span className="mono" title={lastPush.committed.message}>
            {lastPush.committed.message.split('\n')[0]}
          </span>
        </>
      )}
    </span>
  );
}

/**
 * Autonomous Mode's PR counterpart to `LastPush`, rendered alongside it —
 * same ok/error visual pattern (a plain muted line for a successful attempt,
 * `callout-error` for a failed one), so the two read as siblings rather than
 * one being a lesser afterthought.
 */
function LastPullRequest({ lastPullRequest }: { lastPullRequest: NonNullable<GitRemoteConfig['lastPullRequest']> }) {
  if (!lastPullRequest.ok) {
    return (
      <p className="callout-error" style={{ margin: 0 }}>
        Last pull request attempt failed {timeAgo(lastPullRequest.at)}: {lastPullRequest.error ?? 'unknown error'}
      </p>
    );
  }
  return (
    <span className="muted" style={{ fontSize: '0.8rem' }}>
      {lastPullRequest.url ? (
        <>
          Last pull request opened {timeAgo(lastPullRequest.at)} ·{' '}
          <a href={lastPullRequest.url} target="_blank" rel="noreferrer">
            {lastPullRequest.number ? `#${lastPullRequest.number}` : lastPullRequest.url}
          </a>
        </>
      ) : (
        <>Last pull request opened {timeAgo(lastPullRequest.at)}</>
      )}{' '}
      · <span className="mono">{lastPullRequest.branch}</span> &rarr; <span className="mono">{lastPullRequest.base}</span>
    </span>
  );
}

function ConfiguredRemote({ projectId, info }: { projectId: string; info: Extract<RemoteInfo, { configured: true }> }) {
  const queryClient = useQueryClient();
  const { remote, status } = info;
  const [editing, setEditing] = useState(false);
  const [confirmDetach, setConfirmDetach] = useState(false);
  // Force-push is only ever offered after a real non-fast-forward failure in
  // *this* session — it's not something a stale/persisted flag should unlock.
  const [forceAvailable, setForceAvailable] = useState(false);

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['remote', projectId] });
    void queryClient.invalidateQueries({ queryKey: ['projects'] });
  };

  const refresh = useMutation({
    mutationFn: () => api.getRemote(projectId, { refresh: true }),
    onSuccess: (data) => queryClient.setQueryData(['remote', projectId], data),
  });

  const save = useMutation({
    mutationFn: (input: SetRemoteInput) => api.setRemote(projectId, input),
    onSuccess: () => {
      setEditing(false);
      invalidate();
    },
  });

  const detach = useMutation({
    mutationFn: () => api.deleteRemote(projectId),
    onSuccess: () => {
      setConfirmDetach(false);
      invalidate();
    },
  });

  const push = useMutation({
    mutationFn: (opts: { force?: boolean }) => api.pushRemote(projectId, opts),
    onSuccess: () => {
      setForceAvailable(false);
      invalidate();
    },
    onError: (err) => {
      setForceAvailable(err instanceof RemoteApiError && err.kind === 'non-fast-forward');
    },
  });

  const adopt = useMutation({
    mutationFn: () => api.adoptRemote(projectId),
    onSuccess: invalidate,
  });

  if (editing) {
    return (
      <RemoteForm
        initial={remote}
        submitLabel="Save"
        pending={save.isPending}
        error={save.error as Error | null}
        onCancel={() => setEditing(false)}
        onSubmit={(input) => save.mutate(input)}
      />
    );
  }

  return (
    <div className="card stack">
      <div className="spread" style={{ alignItems: 'flex-start' }}>
        <div>
          <div className="mono" style={{ fontSize: '0.9rem', color: 'var(--text-primary)' }}>
            {remote.url}
          </div>
          <div className="row" style={{ gap: 8, marginTop: 6 }}>
            <span className="badge" style={{ color: 'var(--accent-cyan)', background: 'rgba(34,211,238,0.1)', borderColor: 'rgba(34,211,238,0.25)' }}>
              {remote.remoteName} / {status.branch}
            </span>
            {status.dirty && (
              <span className="badge" style={{ color: 'var(--status-review)', background: 'var(--status-review-soft)' }}>
                Dirty working tree
              </span>
            )}
            {status.hasUpstreamRef && (status.ahead !== null || status.behind !== null) && (
              <span className="muted mono" style={{ fontSize: '0.75rem' }}>
                {status.ahead ?? '?'} ahead · {status.behind ?? '?'} behind
              </span>
            )}
            {remote.autoPush && (
              <span className="muted" style={{ fontSize: '0.75rem' }}>
                auto-push on
              </span>
            )}
          </div>
        </div>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => refresh.mutate()} disabled={refresh.isPending}>
          {refresh.isPending ? 'Refreshing…' : 'Refresh'}
        </button>
      </div>

      {status.fetchError && <p className="callout-error">Couldn&apos;t reach remote: {status.fetchError}</p>}
      {remote.lastPush && <LastPush lastPush={remote.lastPush} />}
      {remote.lastPullRequest && <LastPullRequest lastPullRequest={remote.lastPullRequest} />}

      {/* Ahead/behind above is a snapshot; the counts that decide anything are
          the ones taken at loop start, where a divergence blocks the loop
          instead of surfacing as a failed push four stages later. */}
      {status.hasUpstreamRef && (status.ahead ?? 0) > 0 && (status.behind ?? 0) > 0 && (
        <p className="callout-error" style={{ margin: 0 }}>
          This project&apos;s <span className="mono">code/</span> and the remote have both moved on. Loops will not
          start until the two are reconciled by hand &mdash;{' '}
          <Link to="/help#loop-start-sync">what this means and how to clear it</Link>.
        </p>
      )}

      {/* A push publishes committed history only, so loose work needs a commit
          to travel. Pushing now makes that commit — say so before the click,
          since it's a write to the project's repo and shouldn't be a surprise. */}
      {status.dirty && (
        <p className="callout-info" style={{ margin: 0 }}>
          Uncommitted changes in this project&apos;s <span className="mono">code/</span>. Pushing will commit them first,
          with a generated message describing the change, then publish. Files that look like credentials
          (<span className="mono">.env</span>, keys, <span className="mono">.ssh/</span>) block the push instead of
          being committed.
        </p>
      )}

      <div className="row">
        <button type="button" className="btn btn-primary btn-sm" onClick={() => push.mutate({})} disabled={push.isPending}>
          {push.isPending ? 'Pushing…' : 'Push now'}
        </button>
        {forceAvailable && (
          <button
            type="button"
            className="btn btn-danger btn-sm"
            onClick={() => push.mutate({ force: true })}
            disabled={push.isPending}
            title="Force-push overwrites the remote branch with this project's local history, permanently discarding any commits on the remote that aren't present locally. Only use this if you're certain the remote copy is safe to lose."
          >
            Force push anyway
          </button>
        )}
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={() => adopt.mutate()}
          disabled={adopt.isPending}
          title="Bootstrap this project's empty code/ from the remote's existing history. Only works before any local commits exist."
        >
          {adopt.isPending ? 'Adopting…' : 'Adopt remote history'}
        </button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEditing(true)}>
          Edit
        </button>
        {!confirmDetach ? (
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setConfirmDetach(true)}>
            Detach
          </button>
        ) : (
          <>
            <span className="muted" style={{ fontSize: '0.8rem' }}>
              Remove this remote link? Nothing already pushed is deleted.
            </span>
            <button type="button" className="btn btn-danger btn-sm" onClick={() => detach.mutate()} disabled={detach.isPending}>
              {detach.isPending ? 'Detaching…' : 'Confirm detach'}
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setConfirmDetach(false)}>
              Cancel
            </button>
          </>
        )}
      </div>

      {/* Shown for every push failure, force-able or not: the force button alone
          doesn't tell the reviewer what git actually rejected. */}
      {push.isError && <p className="callout-error">{(push.error as Error).message}</p>}
      {adopt.isError && <p className="callout-error">{(adopt.error as Error).message}</p>}
      {detach.isError && <p className="callout-error">{(detach.error as Error).message}</p>}
    </div>
  );
}

/**
 * Per-project git remote status/push/edit — rendered as a section on
 * ProjectDetailPage. Unconfigured projects get a collapsed affordance rather
 * than an always-open form, since most projects won't have one.
 */
export function RemotePanel({ projectId }: { projectId: string }) {
  const queryClient = useQueryClient();
  const [connecting, setConnecting] = useState(false);

  const remoteQuery = useQuery({ queryKey: ['remote', projectId], queryFn: () => api.getRemote(projectId) });

  const connect = useMutation({
    mutationFn: (input: SetRemoteInput) => api.setRemote(projectId, input),
    onSuccess: () => {
      setConnecting(false);
      void queryClient.invalidateQueries({ queryKey: ['remote', projectId] });
      void queryClient.invalidateQueries({ queryKey: ['projects'] });
    },
  });

  return (
    <div className="section">
      <div className="spread" style={{ marginBottom: 'var(--space-3)' }}>
        <div className="section-title" style={{ marginBottom: 0 }}>
          Git remote
        </div>
        <Link to="/help#setup" className="help-link muted" style={{ fontSize: '0.78rem' }}>
          Connecting a GitHub repo →
        </Link>
      </div>

      {remoteQuery.isLoading && <div className="skeleton loading-line" style={{ height: 80, width: '100%' }} />}
      {remoteQuery.isError && <p className="callout-error">{(remoteQuery.error as Error).message}</p>}

      {remoteQuery.data?.configured && <ConfiguredRemote projectId={projectId} info={remoteQuery.data} />}

      {remoteQuery.data && !remoteQuery.data.configured && (
        <>
          {!connecting ? (
            <button type="button" className="btn btn-ghost" onClick={() => setConnecting(true)}>
              Connect a git remote
            </button>
          ) : (
            <RemoteForm
              submitLabel="Connect"
              pending={connect.isPending}
              error={connect.error as Error | null}
              onCancel={() => setConnecting(false)}
              onSubmit={(input) => connect.mutate(input)}
            />
          )}
        </>
      )}
    </div>
  );
}
