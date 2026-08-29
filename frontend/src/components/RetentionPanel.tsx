import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';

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

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Loop-count-based artifact retention (backend/src/orchestrator/retention.ts).
 * Shows the effective keep window, what would be pruned next (a real dry-run,
 * not a guess — the preview and the prune button call the same backend
 * planning function), and the outcome of the last automatic or manual run.
 * Rendered on ProjectDetailPage alongside RemotePanel.
 */
export function RetentionPanel({ projectId }: { projectId: string }) {
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);

  const retentionQuery = useQuery({
    queryKey: ['retention', projectId],
    queryFn: () => api.getRetentionPreview(projectId),
  });

  const prune = useMutation({
    mutationFn: () => api.pruneRetention(projectId),
    onSuccess: () => {
      setConfirming(false);
      void queryClient.invalidateQueries({ queryKey: ['retention', projectId] });
    },
  });

  const info = retentionQuery.data;
  const plan = info?.plan;
  const nothingToPrune = !plan || plan.pruneLoopIds.length === 0;

  return (
    <div className="section">
      <div className="spread" style={{ marginBottom: 'var(--space-3)' }}>
        <div className="section-title" style={{ marginBottom: 0 }}>
          Artifact retention
        </div>
        <Link to="/help#retention" className="help-link muted" style={{ fontSize: '0.78rem' }}>
          What gets pruned →
        </Link>
      </div>

      {retentionQuery.isLoading && <div className="skeleton loading-line" style={{ height: 80, width: '100%' }} />}
      {retentionQuery.isError && <p className="callout-error">{(retentionQuery.error as Error).message}</p>}

      {info && (
        <div className="card stack">
          <div className="spread" style={{ alignItems: 'flex-start' }}>
            <div>
              <span className="muted" style={{ fontSize: '0.8rem' }}>
                Keeping the {info.keepLoops} most recent loops
                {!info.enabled && ' — automatic pruning is disabled server-wide'}
              </span>
            </div>
          </div>

          {nothingToPrune ? (
            <p className="muted" style={{ margin: 0, fontSize: '0.85rem' }}>
              Nothing to prune yet.
            </p>
          ) : (
            <div className="stack" style={{ gap: 6 }}>
              <span style={{ fontSize: '0.85rem' }}>
                {plan!.pruneLoopIds.length} loop(s) would be removed, freeing about{' '}
                {formatBytes(plan!.estimatedBytes)}:
              </span>
              <span className="mono muted" style={{ fontSize: '0.78rem' }}>
                {plan!.pruneLoopIds.join(', ')}
              </span>
              {plan!.sessionKeysToPrune.length > 0 && (
                <span className="muted" style={{ fontSize: '0.75rem' }}>
                  {plan!.sessionKeysToPrune.length} session-index entr{plan!.sessionKeysToPrune.length === 1 ? 'y' : 'ies'}{' '}
                  would also be removed (only the current loop's session is ever resumable).
                </span>
              )}
            </div>
          )}

          {info.lastPrune && (
            <span className="muted" style={{ fontSize: '0.75rem' }}>
              Last {info.lastPrune.trigger === 'manual' ? 'manual' : 'automatic'} prune {timeAgo(info.lastPrune.at)}:{' '}
              {info.lastPrune.ok
                ? info.lastPrune.prunedLoopIds.length > 0
                  ? `removed ${info.lastPrune.prunedLoopIds.join(', ')}`
                  : 'nothing to remove'
                : `failed (${info.lastPrune.error})`}
            </span>
          )}

          <div className="row">
            {!confirming ? (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setConfirming(true)}
                disabled={nothingToPrune}
              >
                Prune now
              </button>
            ) : (
              <>
                <span className="muted" style={{ fontSize: '0.8rem' }}>
                  This permanently deletes the loop directories listed above. Continue?
                </span>
                <button type="button" className="btn btn-danger btn-sm" onClick={() => prune.mutate()} disabled={prune.isPending}>
                  {prune.isPending ? 'Pruning…' : 'Confirm prune'}
                </button>
                <button type="button" className="btn btn-ghost btn-sm" onClick={() => setConfirming(false)}>
                  Cancel
                </button>
              </>
            )}
          </div>

          {prune.isError && <p className="callout-error">{(prune.error as Error).message}</p>}
        </div>
      )}
    </div>
  );
}
