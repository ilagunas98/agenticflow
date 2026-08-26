import { useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api/client';

export function KnowledgeBasePage() {
  const { id } = useParams<{ id: string }>();
  const projectId = id!;
  const [category, setCategory] = useState<string>('');
  const [tag, setTag] = useState<string>('');

  const entriesQuery = useQuery({ queryKey: ['knowledge', projectId], queryFn: () => api.getKnowledge(projectId) });

  const { categories, tags } = useMemo(() => {
    const cats = new Set<string>();
    const tagSet = new Set<string>();
    for (const e of entriesQuery.data ?? []) {
      cats.add(e.category);
      for (const t of e.tags) tagSet.add(t);
    }
    return { categories: [...cats].sort(), tags: [...tagSet].sort() };
  }, [entriesQuery.data]);

  const filtered = (entriesQuery.data ?? []).filter(
    (e) => (!category || e.category === category) && (!tag || e.tags.includes(tag)),
  );

  return (
    <div>
      <p>
        <Link to={`/projects/${projectId}`}>&larr; Back to project</Link>
      </p>
      <h1>Knowledge base</h1>
      <p style={{ color: '#666' }}>Learnings accumulated across loops, fed into future Planning/Agent-Design/Implementation prompts.</p>

      {entriesQuery.isLoading && <p>Loading…</p>}
      {entriesQuery.data?.length === 0 && <p>No learnings recorded yet.</p>}

      {(categories.length > 0 || tags.length > 0) && (
        <div style={{ display: 'flex', gap: '1rem', margin: '1rem 0' }}>
          {categories.length > 0 && (
            <label>
              Category{' '}
              <select value={category} onChange={(e) => setCategory(e.target.value)}>
                <option value="">All</option>
                {categories.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            </label>
          )}
          {tags.length > 0 && (
            <label>
              Tag{' '}
              <select value={tag} onChange={(e) => setTag(e.target.value)}>
                <option value="">All</option>
                {tags.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
      )}

      <div style={{ display: 'flex', flexDirection: 'column', gap: '0.6rem' }}>
        {filtered.map((entry) => (
          <div key={entry.id} style={{ border: '1px solid #ddd', borderRadius: 8, padding: '0.8rem 1rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.8em', color: '#888' }}>
              <span>
                {entry.category} · {entry.loopId}
              </span>
              <span>{new Date(entry.createdAt).toLocaleDateString()}</span>
            </div>
            <h4 style={{ margin: '0.2rem 0' }}>{entry.title}</h4>
            <p style={{ margin: 0 }}>{entry.body}</p>
            {entry.tags.length > 0 && (
              <p style={{ margin: '0.4rem 0 0', fontSize: '0.8em', color: '#666' }}>{entry.tags.join(', ')}</p>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
