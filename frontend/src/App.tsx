import { useEffect, useState } from 'react';
import { api, type Project } from './api/client';
import './App.css';

function App() {
  const [health, setHealth] = useState<'checking' | 'ok' | 'unreachable'>('checking');
  const [projects, setProjects] = useState<Project[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .health()
      .then(() => setHealth('ok'))
      .catch(() => setHealth('unreachable'));

    api
      .listProjects()
      .then(setProjects)
      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
  }, []);

  return (
    <main style={{ fontFamily: 'system-ui, sans-serif', maxWidth: 720, margin: '2rem auto', padding: '0 1rem' }}>
      <h1>Claude Project Pipeline</h1>
      <p>
        Backend: <strong>{health}</strong>
      </p>

      <h2>Projects</h2>
      {error && <p style={{ color: 'crimson' }}>Failed to load projects: {error}</p>}
      {!error && projects.length === 0 && <p>No projects yet.</p>}
      <ul>
        {projects.map((p) => (
          <li key={p.id}>
            <strong>{p.name}</strong> — loop {p.currentLoop}, stage {p.currentStage}
          </li>
        ))}
      </ul>

      <p style={{ color: '#888', fontSize: '0.9em' }}>
        This is a placeholder UI for the scaffolding/state-machine vertical slice. The full dashboard,
        review screens, and live output stream arrive in a later build phase.
      </p>
    </main>
  );
}

export default App;
