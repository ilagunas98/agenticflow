import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { motion, AnimatePresence } from 'framer-motion';
import { api, type ProjectSummary } from '../api/client';

const STAGE_BADGE: React.CSSProperties = {
  color: 'var(--accent-cyan)',
  background: 'rgba(34,211,238,0.12)',
  borderColor: 'rgba(34,211,238,0.3)',
};

/**
 * The "does this need me?" line. With auto-advance on, a review gate is the only
 * thing that stalls a project, so which projects are waiting is the question the
 * dashboard most needs to answer.
 */
function ProjectStatus({ project }: { project: ProjectSummary }) {
  if (project.awaitingReview) {
    return (
      <Link
        to={`/projects/${project.id}/review`}
        style={{ color: 'var(--status-review)', fontSize: '0.8rem', fontWeight: 600 }}
      >
        Waiting on your review →
      </Link>
    );
  }
  if (project.hasFailed) {
    return (
      <Link
        to={`/projects/${project.id}`}
        style={{ color: 'var(--status-danger)', fontSize: '0.8rem', fontWeight: 600 }}
      >
        Needs attention →
      </Link>
    );
  }
  if (project.isRunning) {
    return (
      <span className="muted" style={{ fontSize: '0.8rem', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
        <span className="badge-dot pulse" style={{ color: 'var(--status-running)' }} />
        Building…
      </span>
    );
  }
  if (project.canStartLoop) {
    return (
      <span className="muted" style={{ fontSize: '0.8rem' }}>
        {project.currentLoop > 0 ? 'Idle — ready for work' : 'No loops yet'}
      </span>
    );
  }
  return (
    <span className="muted" style={{ fontSize: '0.8rem' }}>
      Ready to start {project.currentStage.replace(/_/g, ' ').toLowerCase()}
    </span>
  );
}

export function ProjectListPage() {
  const queryClient = useQueryClient();
  const projectsQuery = useQuery({ queryKey: ['projects'], queryFn: api.listProjects, refetchInterval: 5000 });
  const [showForm, setShowForm] = useState(false);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [techStack, setTechStack] = useState('');
  const [remoteUrl, setRemoteUrl] = useState('');
  const [remoteWarning, setRemoteWarning] = useState<string | undefined>();

  const createProject = useMutation({
    mutationFn: () =>
      api.createProject({
        name,
        description,
        techStack: techStack || undefined,
        remote: remoteUrl ? { url: remoteUrl } : undefined,
      }),
    onSuccess: (result) => {
      setShowForm(false);
      setName('');
      setDescription('');
      setTechStack('');
      setRemoteUrl('');
      // The project WAS created either way — a failed remote attach is a
      // warning to surface, not something that should read as an error state.
      setRemoteWarning(result.remoteError);
      void queryClient.invalidateQueries({ queryKey: ['projects'] });
    },
  });

  return (
    <div>
      <div className="page-header">
        <div>
          <h1>Projects</h1>
          <p style={{ marginTop: 4 }}>Ideation → planning → agent design → implementation → bug fix, on repeat.</p>
        </div>
        <button type="button" className={`btn ${showForm ? '' : 'btn-primary'}`} onClick={() => setShowForm((v) => !v)}>
          {showForm ? 'Cancel' : '+ New project'}
        </button>
      </div>

      <AnimatePresence>
        {showForm && (
          <motion.form
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
            transition={{ duration: 0.2, ease: 'easeOut' }}
            onSubmit={(e) => {
              e.preventDefault();
              createProject.mutate();
            }}
            className="card stack"
            style={{ maxWidth: 480, marginBottom: 'var(--space-5)', overflow: 'hidden' }}
          >
            <label className="field">
              <span className="field-label">Name</span>
              <input required value={name} onChange={(e) => setName(e.target.value)} />
            </label>
            <label className="field">
              <span className="field-label">Description</span>
              <textarea required value={description} onChange={(e) => setDescription(e.target.value)} rows={2} />
            </label>
            <label className="field">
              <span className="field-label">Tech stack (optional)</span>
              <input value={techStack} onChange={(e) => setTechStack(e.target.value)} />
            </label>
            <label className="field">
              <span className="field-label">Git remote URL (optional)</span>
              <input
                value={remoteUrl}
                onChange={(e) => setRemoteUrl(e.target.value)}
                placeholder="https://github.com/you/repo.git"
              />
              <span className="field-hint">
                Attaches on creation. For a private repo, set the credential up from the project page afterward.{' '}
                <Link to="/help#setup" className="help-link">
                  How to connect GitHub
                </Link>
              </span>
            </label>
            <button type="submit" className="btn btn-primary" disabled={createProject.isPending} style={{ alignSelf: 'flex-start' }}>
              {createProject.isPending ? 'Creating…' : 'Create project'}
            </button>
            {createProject.isError && <p className="callout-error">{(createProject.error as Error).message}</p>}
          </motion.form>
        )}
      </AnimatePresence>

      {remoteWarning && (
        <p className="callout-error section" style={{ marginTop: 0, marginBottom: 'var(--space-5)' }}>
          Project created, but the git remote couldn&apos;t be attached: {remoteWarning}. You can retry from the
          project page.
        </p>
      )}

      {projectsQuery.isLoading && (
        <div className="grid-cards">
          {[0, 1, 2].map((i) => (
            <div key={i} className="card" style={{ height: 108 }}>
              <div className="skeleton loading-line" style={{ width: '50%', height: '1.1rem' }} />
              <div className="skeleton loading-line" style={{ width: '85%' }} />
              <div className="skeleton loading-line" style={{ width: '30%' }} />
            </div>
          ))}
        </div>
      )}
      {projectsQuery.isError && <p className="callout-error">{(projectsQuery.error as Error).message}</p>}
      {projectsQuery.data?.length === 0 && !projectsQuery.isLoading && (
        <p className="muted">No projects yet — create one to start a pipeline.</p>
      )}

      <div className="grid-cards">
        {projectsQuery.data?.map((p, i) => (
          <motion.div
            key={p.id}
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.25, delay: i * 0.04, ease: 'easeOut' }}
            className="card card-interactive"
            style={{ display: 'flex', flexDirection: 'column', height: '100%' }}
          >
            <Link to={`/projects/${p.id}`} className="card-title-link" style={{ display: 'block' }}>
              <h3>{p.name}</h3>
              <p style={{ marginTop: 6, fontSize: '0.85rem' }}>{p.description}</p>
            </Link>

            <div className="row" style={{ marginTop: 'var(--space-4)', justifyContent: 'space-between' }}>
              <span className="muted mono">loop {p.currentLoop}</span>
              <div className="row" style={{ gap: 6 }}>
                {p.hasRemote && (
                  <span
                    className="badge"
                    title="This project has a git remote attached"
                    style={{ color: 'var(--status-success)', background: 'var(--status-success-soft)', borderColor: 'rgba(52,211,153,0.25)' }}
                  >
                    Remote
                  </span>
                )}
                <span className="badge" style={STAGE_BADGE}>
                  {p.currentStage.replace(/_/g, ' ')}
                </span>
              </div>
            </div>

            <div
              className="row"
              style={{
                marginTop: 'var(--space-3)',
                paddingTop: 'var(--space-3)',
                borderTop: '1px solid var(--border)',
                justifyContent: 'space-between',
              }}
            >
              <ProjectStatus project={p} />
              {/* The whole point of the feature form: when a project is idle, the
                  fastest path from "I have an idea" to a running loop. */}
              {p.canStartLoop && (
                <Link to={`/submit?project=${p.id}`} className="btn btn-ghost btn-sm">
                  + Feature
                </Link>
              )}
            </div>
          </motion.div>
        ))}
      </div>
    </div>
  );
}
