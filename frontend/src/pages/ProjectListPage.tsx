import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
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
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <h1>Projects</h1>
        <button type="button" onClick={() => setShowForm((v) => !v)}>
          {showForm ? 'Cancel' : '+ New project'}
        </button>
      </div>

      {showForm && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            createProject.mutate();
          }}
          style={{ border: '1px solid #ddd', borderRadius: 8, padding: '1rem', marginBottom: '1.5rem', display: 'flex', flexDirection: 'column', gap: '0.6rem', maxWidth: 480 }}
        >
          <label>
            Name
            <input required value={name} onChange={(e) => setName(e.target.value)} style={{ width: '100%' }} />
          </label>
          <label>
            Description
            <textarea required value={description} onChange={(e) => setDescription(e.target.value)} rows={2} style={{ width: '100%' }} />
          </label>
          <label>
            Tech stack (optional)
            <input value={techStack} onChange={(e) => setTechStack(e.target.value)} style={{ width: '100%' }} />
          </label>
          <button type="submit" disabled={createProject.isPending}>
            {createProject.isPending ? 'Creating…' : 'Create project'}
          </button>
          {createProject.isError && <p style={{ color: 'crimson' }}>{(createProject.error as Error).message}</p>}
        </form>
      )}

      {projectsQuery.isLoading && <p>Loading…</p>}
      {projectsQuery.isError && <p style={{ color: 'crimson' }}>{(projectsQuery.error as Error).message}</p>}
      {projectsQuery.data?.length === 0 && <p>No projects yet.</p>}

      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
        {projectsQuery.data?.map((p) => (
          <Link
            key={p.id}
            to={`/projects/${p.id}`}
            style={{
              border: '1px solid #ddd',
              borderRadius: 8,
              padding: '0.9rem 1.1rem',
              textDecoration: 'none',
              color: 'inherit',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
            }}
          >
            <div>
              <strong>{p.name}</strong>
              <div style={{ fontSize: '0.85em', color: '#666' }}>{p.description}</div>
            </div>
            <div style={{ fontSize: '0.85em', color: '#444', textAlign: 'right' }}>
              loop {p.currentLoop}
              <br />
              {p.currentStage}
            </div>
          </Link>
        ))}
      </div>
    </div>
  );
}
