import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { MarkdownViewer } from '../components/MarkdownViewer';
import {
  api,
  UpdateApiError,
  type UpdateBlocker,
  type UpdateCheck,
  type UpdateStatusRecord,
  type VerificationRun,
} from '../api/client';

/**
 * The app's own update page: what's waiting, what it changes, and — when
 * nothing is in the way — the one button that takes it.
 *
 * The unusual part is the ending. Applying an update fast-forwards the checkout
 * the server runs from, which hot-reloads it, so the POST that started the
 * update usually never gets a response. That dropped connection is the *success*
 * path, not an error: the page switches to "restarting", waits for /health, and
 * then reads the outcome from `/api/app/update/status`, which reconciles the
 * persisted record against the repo's actual HEAD.
 */

function blockerText(blocker: UpdateBlocker, check: UpdateCheck): { title: string; detail: string } {
  switch (blocker) {
    case 'dirty':
      return {
        title: 'This checkout has uncommitted changes',
        detail:
          'Updating fast-forwards the repository the server runs from, and loose edits there would be at risk. Commit or stash them on the server, then refresh.',
      };
    case 'diverged':
      return {
        title: 'Local and remote history have both moved',
        detail: `This checkout has ${check.ahead} commit${check.ahead === 1 ? '' : 's'} the update source doesn't, and it has ${check.behind} this one doesn't. Only a human should decide how those reconcile — nothing here will merge, rebase, or force anything.`,
      };
    case 'stage-running':
      return {
        title: 'A Claude stage is still running',
        detail: `Updating restarts the server, which would kill it: ${check.runningStages
          .map((s) => `${s.projectId} (${s.stage})`)
          .join(', ')}. Wait for it to reach a review gate.`,
      };
    case 'no-remote':
      return {
        title: 'No update source configured',
        detail: 'The repository the server runs from has no remote to update from.',
      };
    case 'unavailable':
      return {
        title: 'The configured repository is missing',
        detail: 'MIRROR_REPO_PATH does not point at a git repository on this server.',
      };
    case 'disabled':
      return {
        title: 'Updates are turned off',
        detail: 'Set MIRROR_REPO_PATH (and UPDATE_ENABLED=true) in the server environment to enable them.',
      };
  }
}

function Verification({ runs }: { runs: VerificationRun[] }) {
  if (runs.length === 0) return null;
  return (
    <div className="stack" style={{ gap: 'var(--space-2)' }}>
      {runs.map((run, i) => (
        <div key={`${run.command}-${i}`}>
          <div className="row" style={{ gap: 8 }}>
            <span className="mono" style={{ fontSize: '0.8rem' }}>
              {run.ok ? '✓' : '✗'} {run.command}
            </span>
            <span className="muted" style={{ fontSize: '0.75rem' }}>
              {Math.round(run.durationMs / 100) / 10}s
            </span>
          </div>
          {!run.ok && run.output && (
            <pre className="help-code" style={{ overflowX: 'auto', marginTop: 6 }}>
              {run.output}
            </pre>
          )}
        </div>
      ))}
    </div>
  );
}

function CommitList({ check }: { check: UpdateCheck }) {
  return (
    <details>
      <summary className="muted" style={{ cursor: 'pointer', fontSize: '0.85rem' }}>
        {check.commits.length} commit{check.commits.length === 1 ? '' : 's'} · {check.files.length} file
        {check.files.length === 1 ? '' : 's'} changed
      </summary>
      <div className="stack" style={{ gap: 'var(--space-2)', marginTop: 'var(--space-3)' }}>
        {check.commits.map((c) => (
          <div key={c.sha}>
            <span className="mono" style={{ fontSize: '0.8rem' }}>
              {c.shortSha}
            </span>{' '}
            {c.subject}
            <div className="muted" style={{ fontSize: '0.75rem' }}>
              {c.author} · {new Date(c.date).toLocaleString()}
            </div>
          </div>
        ))}
      </div>
    </details>
  );
}

/** Polls /health until the restarted server answers, then reads the outcome. */
function useRestartWatch(active: boolean): UpdateStatusRecord | undefined {
  const [record, setRecord] = useState<UpdateStatusRecord | undefined>();

  useEffect(() => {
    if (!active) return;
    let cancelled = false;

    const tick = async () => {
      try {
        // Through the client so a backend on another origin still works. It
        // throws while the server is down, which the catch below expects.
        await api.health();
        const status = await api.getUpdateStatus();
        if (!cancelled && status) setRecord(status);
      } catch {
        // Still down — that's the expected state for the first few seconds.
      }
    };

    void tick();
    const timer = setInterval(tick, 2000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [active]);

  return record;
}

export function UpdatePage() {
  const queryClient = useQueryClient();
  const [restarting, setRestarting] = useState(false);
  const restartRecord = useRestartWatch(restarting);

  const check = useQuery({ queryKey: ['app-update'], queryFn: () => api.getUpdate(), retry: false });
  const notes = useQuery({
    queryKey: ['app-update-notes', check.data?.targetSha],
    queryFn: () => api.getUpdateNotes(),
    enabled: Boolean(check.data?.available),
    retry: false,
    // Patch notes cost a Claude call the first time; don't re-ask on remount.
    staleTime: Infinity,
  });

  const refresh = useMutation({
    mutationFn: () => api.getUpdate({ refresh: true }),
    onSuccess: (data) => queryClient.setQueryData(['app-update'], data),
  });

  const apply = useMutation({
    mutationFn: (targetSha: string) => api.applyUpdate(targetSha),
    onError: (err) => {
      // A dropped connection here is the success path: the merge restarted the
      // server before it could answer. A structured UpdateApiError is a real
      // refusal — the gate said no, and the server is still up.
      if (!(err instanceof UpdateApiError)) setRestarting(true);
    },
    onSuccess: () => setRestarting(true),
  });

  const data = check.data;
  const applyError = apply.error instanceof UpdateApiError ? apply.error : undefined;

  return (
    <div className="page-narrow">
      <Link to="/" className="back-link">
        ← Projects
      </Link>

      <div className="page-header">
        <div>
          <h1>Update</h1>
          <p className="muted" style={{ marginTop: 4 }}>
            Bring this server up to the latest code on{' '}
            <span className="mono">
              {data ? `${data.remoteName}/${data.branch}` : 'the update source'}
            </span>
            .{' '}
            <Link to="/help#updating" className="help-link">
              How updating works
            </Link>
          </p>
        </div>
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          onClick={() => refresh.mutate()}
          disabled={refresh.isPending || restarting}
        >
          {refresh.isPending ? 'Checking…' : 'Check now'}
        </button>
      </div>

      {check.isLoading && <div className="skeleton loading-line" style={{ height: 96, width: '100%' }} />}
      {check.isError && <p className="callout-error">{(check.error as Error).message}</p>}

      {/* --- Applying / restarting ------------------------------------------ */}
      {restarting && (
        <div className="section">
          <div className="card stack">
            {!restartRecord && (
              <>
                <div className="row" style={{ gap: 8 }}>
                  <span className="badge-dot pulse" aria-hidden />
                  <strong>Restarting the server…</strong>
                </div>
                <p className="muted" style={{ margin: 0, fontSize: '0.85rem' }}>
                  The update was applied and the server is reloading. This page reconnects on its own.
                </p>
              </>
            )}
            {restartRecord?.phase === 'applied' && (
              <>
                <p className="callout-info" style={{ margin: 0 }}>
                  Updated to <span className="mono">{restartRecord.toSha.slice(0, 7)}</span>.
                  {restartRecord.depsInstalled ? ' Dependencies were reinstalled.' : ''}
                </p>
                <div className="row">
                  <button type="button" className="btn btn-primary btn-sm" onClick={() => window.location.reload()}>
                    Reload the app
                  </button>
                </div>
              </>
            )}
            {restartRecord?.phase === 'failed' && (
              <>
                <p className="callout-error" style={{ margin: 0 }}>
                  {restartRecord.error ?? 'The update failed.'}
                </p>
                <Verification runs={restartRecord.verification} />
              </>
            )}
          </div>
        </div>
      )}

      {/* --- A refusal from the gate ---------------------------------------- */}
      {applyError && !restarting && (
        <div className="section">
          <p className="callout-error">{applyError.message}</p>
          {applyError.verification && <Verification runs={applyError.verification} />}
          <p className="muted" style={{ fontSize: '0.8rem' }}>
            Nothing was changed — the server is still running the version it was.
          </p>
        </div>
      )}

      {/* --- Nothing to do -------------------------------------------------- */}
      {data && !data.available && !restarting && (
        <div className="section">
          <div className="card stack">
            <strong>You're up to date.</strong>
            <span className="muted" style={{ fontSize: '0.85rem' }}>
              Running <span className="mono">{data.currentSha.slice(0, 7) || 'unknown'}</span>
              {data.enabled ? '' : ' · updates are disabled on this server'}
            </span>
            {data.fetchError && (
              <p className="callout-warn" style={{ margin: 0 }}>
                Couldn't reach the update source: {data.fetchError}
              </p>
            )}
            {data.blockers
              .filter((b) => b === 'disabled' || b === 'no-remote' || b === 'unavailable')
              .map((b) => {
                const { title, detail } = blockerText(b, data);
                return (
                  <p key={b} className="callout-info" style={{ margin: 0 }}>
                    <strong>{title}.</strong> {detail}
                  </p>
                );
              })}
          </div>
        </div>
      )}

      {/* --- An update is waiting ------------------------------------------- */}
      {data?.available && !restarting && (
        <>
          <div className="section">
            <div className="card stack">
              <div className="spread" style={{ alignItems: 'flex-start' }}>
                <div>
                  <strong>
                    {data.behind} new commit{data.behind === 1 ? '' : 's'}
                  </strong>
                  <div className="muted mono" style={{ fontSize: '0.8rem', marginTop: 4 }}>
                    {data.currentSha.slice(0, 7)} → {data.targetSha?.slice(0, 7)}
                  </div>
                </div>
              </div>
              <CommitList check={data} />
            </div>
          </div>

          <div className="section">
            <div className="section-title">What's new</div>
            {notes.isLoading && <div className="skeleton loading-line" style={{ height: 80, width: '100%' }} />}
            {notes.isError && (
              <p className="callout-warn">Couldn't build the patch notes: {(notes.error as Error).message}</p>
            )}
            {notes.data && (
              <div className="card">
                <MarkdownViewer markdown={notes.data.markdown} />
                {!notes.data.generated && (
                  <p className="muted" style={{ fontSize: '0.75rem', marginTop: 'var(--space-3)' }}>
                    Raw commit messages — no summary was generated for this update.
                  </p>
                )}
              </div>
            )}
          </div>

          <div className="section">
            {data.blockers.map((b) => {
              const { title, detail } = blockerText(b, data);
              return (
                <p key={b} className="callout-warn">
                  <strong>{title}.</strong> {detail}
                </p>
              );
            })}

            {data.depsChanged && data.blockers.length === 0 && (
              <p className="callout-info">
                This update changes dependencies, so <span className="mono">npm install</span> runs as part of it. It
                will take longer than usual.
              </p>
            )}

            {data.blockers.length === 0 && (
              <p className="muted" style={{ fontSize: '0.85rem' }}>
                The incoming code is checked out and verified in a throwaway copy first. If it doesn't build, nothing
                changes here. If it does, this server updates and restarts — which takes a few seconds.
              </p>
            )}

            <div className="row">
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => data?.targetSha && apply.mutate(data.targetSha)}
                disabled={apply.isPending || data.blockers.length > 0}
              >
                {apply.isPending ? 'Verifying…' : 'Update and restart'}
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
