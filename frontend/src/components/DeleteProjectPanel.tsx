import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { api } from '../api/client';

/**
 * Deleting a project is the only irreversible loss of user data in the app, so
 * this asks for more than any other destructive control here does: the name has
 * to be typed, and the server checks it too.
 *
 * The copy's job is to be specific about what does and does not disappear.
 * "Are you sure?" tells the operator nothing they don't already know; what they
 * actually need is that the GitHub remote survives and the local history does
 * not.
 */
export function DeleteProjectPanel({
  projectId,
  projectName,
  isRunning,
}: {
  projectId: string;
  projectName: string;
  isRunning: boolean;
}) {
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');

  const remove = useMutation({
    mutationFn: () => api.deleteProject(projectId, typed),
    onSuccess: () => navigate('/'),
  });

  const matches = typed === projectName;

  return (
    <div className="section">
      <div className="section-title">Danger zone</div>
      <div className="card danger-zone stack">
        {!open ? (
          <>
            <p className="field-hint" style={{ margin: 0 }}>
              Deleting removes this project&apos;s plans, loops, knowledge base and local code from the server.
              The GitHub remote is untouched — anything already pushed stays on GitHub.
            </p>
            <button
              type="button"
              className="btn btn-danger btn-sm"
              style={{ alignSelf: 'flex-start' }}
              onClick={() => setOpen(true)}
              disabled={isRunning}
              title={isRunning ? 'A stage is running. Wait for it to finish.' : undefined}
            >
              Delete project
            </button>
            {isRunning && (
              <p className="muted" style={{ margin: 0, fontSize: '0.78rem' }}>
                A stage is running right now. It can&apos;t be cancelled, so deleting waits until it finishes.
              </p>
            )}
          </>
        ) : (
          <>
            <p style={{ margin: 0, fontSize: '0.88rem' }}>
              This permanently deletes <strong>{projectName}</strong> and everything under it: every loop, plan,
              agent team, diff, knowledge entry and the local <code className="mono">code/</code> checkout.
              It can&apos;t be undone.
            </p>
            <p className="field-hint" style={{ margin: 0 }}>
              Not affected: the GitHub remote and anything already pushed to it, and Claude session transcripts in{' '}
              <code className="mono">~/.claude</code>.
            </p>
            <label className="field">
              <span className="field-label">Type {projectName} to confirm</span>
              <input
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                placeholder={projectName}
                autoComplete="off"
                aria-label={`Type ${projectName} to confirm deletion`}
              />
            </label>
            <div className="row">
              <button
                type="button"
                className="btn btn-danger btn-sm"
                disabled={!matches || remove.isPending}
                onClick={() => remove.mutate()}
              >
                {remove.isPending ? 'Deleting…' : 'Delete permanently'}
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => {
                  setOpen(false);
                  setTyped('');
                }}
              >
                Cancel
              </button>
            </div>
            {remove.isError && <p className="callout-error">{(remove.error as Error).message}</p>}
          </>
        )}
      </div>
    </div>
  );
}
