import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { motion, AnimatePresence } from 'framer-motion';
import { api } from '../api/client';

export function ProjectListPage() {
  const queryClient = useQueryClient();
  const projectsQuery = useQuery({ queryKey: ['projects'], queryFn: api.listProjects, refetchInterval: 5000 });
  const [showForm, setShowForm] = useState(false);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [techStack, setTechStack] = useState('');

  const createProject = useMutation({
    mutationFn: () => api.createProject({ name, description, techStack: techStack || undefined }),
    onSuccess: () => {
      setShowForm(false);
      setName('');
      setDescription('');
      setTechStack('');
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
            <button type="submit" className="btn btn-primary" disabled={createProject.isPending} style={{ alignSelf: 'flex-start' }}>
              {createProject.isPending ? 'Creating…' : 'Create project'}
            </button>
            {createProject.isError && <p className="callout-error">{(createProject.error as Error).message}</p>}
          </motion.form>
        )}
      </AnimatePresence>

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
          >
            <Link to={`/projects/${p.id}`} className="card card-link" style={{ display: 'block', height: '100%' }}>
              <div className="spread" style={{ alignItems: 'flex-start' }}>
                <h3>{p.name}</h3>
              </div>
              <p style={{ marginTop: 6, fontSize: '0.85rem' }}>{p.description}</p>
              <div className="row" style={{ marginTop: 'var(--space-4)', justifyContent: 'space-between' }}>
                <span className="muted mono">loop {p.currentLoop}</span>
                <span className="badge" style={{ color: 'var(--accent-cyan)', background: 'rgba(34,211,238,0.12)', borderColor: 'rgba(34,211,238,0.3)' }}>
                  {p.currentStage.replace(/_/g, ' ')}
                </span>
              </div>
            </Link>
          </motion.div>
        ))}
      </div>
    </div>
  );
}
