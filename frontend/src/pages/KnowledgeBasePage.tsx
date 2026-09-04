import { useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api/client';
import { useLoopTitles } from '../lib/useLoopTitles';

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

  const loopIdsForTitles = useMemo(
    () => [...new Set((entriesQuery.data ?? []).map((e) => e.loopId))],
    [entriesQuery.data],
  );
  const loopTitles = useLoopTitles(projectId, loopIdsForTitles);

  return (
    <div className="page-narrow">
      <Link to={`/projects/${projectId}`} className="back-link">
        &larr; Back to project
      </Link>
      <h1>Knowledge base</h1>
      <p style={{ marginTop: 4 }}>Learnings accumulated across loops, fed into future Planning/Agent-Design/Implementation prompts.</p>

      {entriesQuery.isLoading && (
        <div className="stack section">
          {[0, 1].map((i) => (
            <div key={i} className="skeleton loading-line" style={{ height: 60, width: '100%' }} />
          ))}
        </div>
      )}
      {entriesQuery.data?.length === 0 && <p className="muted section">No learnings recorded yet.</p>}

      {(categories.length > 0 || tags.length > 0) && (
        <div className="row section">
          {categories.length > 0 && (
            <label className="field" style={{ minWidth: 160 }}>
              <span className="field-label">Category</span>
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
            <label className="field" style={{ minWidth: 160 }}>
              <span className="field-label">Tag</span>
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

      <div className="stack section">
        {filtered.map((entry) => (
          <div key={entry.id} className="card card-tight">
            <div className="spread">
              <span className="muted mono" style={{ fontSize: '0.75rem' }}>
                {entry.category} · {entry.loopId}
                {loopTitles[entry.loopId] ? ` (${loopTitles[entry.loopId]})` : ''}
              </span>
              <span className="muted" style={{ fontSize: '0.75rem' }}>
                {new Date(entry.createdAt).toLocaleDateString()}
              </span>
            </div>
            <h4 style={{ margin: '0.35rem 0' }}>{entry.title}</h4>
            <p style={{ margin: 0 }}>{entry.body}</p>
            {entry.tags.length > 0 && (
              <div className="row" style={{ marginTop: 'var(--space-3)', gap: 6 }}>
                {entry.tags.map((t) => (
                  <span key={t} className="badge badge-cyan">
                    {t}
                  </span>
                ))}
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
