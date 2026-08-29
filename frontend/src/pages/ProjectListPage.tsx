import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { motion, AnimatePresence } from 'framer-motion';
import { api, type ProjectSummary, type StateAndHistory } from '../api/client';
import { LoopRing } from '../components/LoopRing';
import { Sparkline } from '../components/charts/Sparkline';
import { formatRelative, spendByLoop } from '../lib/pipelineMetrics';

type FilterKey = 'all' | 'attention' | 'running' | 'idle';
type SortKey = 'attention' | 'activity' | 'name';

const FILTER_KEY = 'agenticflow.overview.filter';
const SORT_KEY = 'agenticflow.overview.sort';

function readStored<T extends string>(key: string, fallback: T): T {
  try {
    return (sessionStorage.getItem(key) as T) ?? fallback;
  } catch {
    return fallback;
  }
}

function store(key: string, value: string): void {
  try {
    sessionStorage.setItem(key, value);
  } catch {
    // Blocked storage just means the choice doesn't survive a reload.
  }
}

/** The "does this need me?" line — the question the overview exists to answer. */
function ProjectStatus({ project }: { project: ProjectSummary }) {
  if (project.awaitingReview) {
    return (
      <Link to={`/projects/${project.id}/review`} className="status-line status-review">
        Waiting on your review →
      </Link>
    );
  }
  if (project.hasFailed) {
    return (
      <Link to={`/projects/${project.id}`} className="status-line status-failed">
        Needs attention →
      </Link>
    );
  }
  if (project.isRunning) {
    return (
      <span className="status-line status-building">
        <span className="badge-dot pulse" style={{ color: 'var(--status-running)' }} />
        Building…
      </span>
    );
  }
  if (project.canStartLoop) {
    return (
      <span className="status-line muted">
        {project.currentLoop > 0 ? 'Idle — ready for work' : 'No loops yet'}
      </span>
    );
  }
  return (
    <span className="status-line muted" title={project.blockedReason}>
      Ready to start {project.currentStage.replace(/_/g, ' ').toLowerCase()}
    </span>
  );
}

export function ProjectListPage() {
  const queryClient = useQueryClient();
  const projectsQuery = useQuery({ queryKey: ['projects'], queryFn: api.listProjects, refetchInterval: 5000 });
  const projects = useMemo(() => projectsQuery.data ?? [], [projectsQuery.data]);

  /**
   * Per-project pipeline state, for the cost and progress the list never showed.
   *
   * Reuses the detail page's exact query key, so opening a project is instant
   * off this cache rather than a fresh request. Polls at 15s rather than the
   * detail page's 5s: this is N requests, and N of them every 5 seconds is a
   * different proposition from one.
   *
   * O(N) requests is fine at the scale this app runs at (one project today,
   * realistically under twenty) and keeps the whole overview free of backend
   * work. If it ever outgrows that, the fix is an `?include=state` parameter on
   * GET /api/projects reusing the existing summarize() — not a cache here.
   */
  const stateQueries = useQueries({
    queries: projects.map((p) => ({
      queryKey: ['state', p.id],
      queryFn: () => api.getState(p.id),
      refetchInterval: 15_000,
    })),
  });

  const stateById = useMemo(() => {
    const map = new Map<string, StateAndHistory>();
    projects.forEach((p, i) => {
      const data = stateQueries[i]?.data;
      if (data) map.set(p.id, data);
    });
    return map;
  }, [projects, stateQueries]);

  const totalSpend = useMemo(
    () =>
      [...stateById.values()].reduce(
        (sum, s) => sum + Object.values(s.spend).reduce((a, r) => a + r.costUsd, 0),
        0,
      ),
    [stateById],
  );

  const counts = useMemo(
    () => ({
      total: projects.length,
      attention: projects.filter((p) => p.awaitingReview || p.hasFailed).length,
      running: projects.filter((p) => p.isRunning).length,
      idle: projects.filter((p) => !p.isRunning && !p.awaitingReview && !p.hasFailed).length,
    }),
    [projects],
  );

  const [filter, setFilter] = useState<FilterKey>(() => readStored<FilterKey>(FILTER_KEY, 'all'));
  const [sort, setSort] = useState<SortKey>(() => readStored<SortKey>(SORT_KEY, 'attention'));
  const [search, setSearch] = useState('');

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    const matched = projects.filter((p) => {
      if (q && !`${p.name} ${p.description}`.toLowerCase().includes(q)) return false;
      if (filter === 'attention') return p.awaitingReview || p.hasFailed;
      if (filter === 'running') return p.isRunning;
      if (filter === 'idle') return !p.isRunning && !p.awaitingReview && !p.hasFailed;
      return true;
    });

    const attentionRank = (p: ProjectSummary) =>
      p.awaitingReview ? 0 : p.hasFailed ? 1 : p.isRunning ? 2 : 3;

    return [...matched].sort((a, b) => {
      if (sort === 'name') return a.name.localeCompare(b.name);
      if (sort === 'activity') {
        const at = (p: ProjectSummary) => stateById.get(p.id)?.state?.updatedAt ?? p.createdAt;
        return new Date(at(b)).getTime() - new Date(at(a)).getTime();
      }
      return attentionRank(a) - attentionRank(b) || a.name.localeCompare(b.name);
    });
  }, [projects, filter, sort, search, stateById]);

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

  const filters: Array<{ key: FilterKey; label: string; count: number }> = [
    { key: 'all', label: 'All', count: counts.total },
    { key: 'attention', label: 'Needs you', count: counts.attention },
    { key: 'running', label: 'Building', count: counts.running },
    { key: 'idle', label: 'Idle', count: counts.idle },
  ];

  return (
    <div className="page-wide">
      <div className="page-header">
        <div>
          <h1>Overview</h1>
          <p style={{ marginTop: 4 }}>Ideation → planning → agent design → implementation → bug fix, on repeat.</p>
        </div>
        <button type="button" className={`btn ${showForm ? '' : 'btn-primary'}`} onClick={() => setShowForm((v) => !v)}>
          {showForm ? 'Cancel' : '+ New project'}
        </button>
      </div>

      {projects.length > 0 && (
        <div className="stat-grid" style={{ marginBottom: 'var(--space-5)' }}>
          <div className="stat">
            <span className="stat-label">Projects</span>
            <span className="stat-value">{counts.total}</span>
          </div>
          <div className={`stat${counts.attention > 0 ? ' stat-warn' : ''}`}>
            <span className="stat-label">Needs you</span>
            <span className="stat-value">{counts.attention}</span>
            <span className="stat-sub">{counts.attention === 0 ? 'nothing waiting' : 'review or failure'}</span>
          </div>
          <div className="stat">
            <span className="stat-label">Building</span>
            <span className="stat-value">{counts.running}</span>
            <span className="stat-sub">{counts.running > 0 ? 'spending now' : 'idle'}</span>
          </div>
          <div className="stat stat-accent">
            <span className="stat-label">Total spend</span>
            <span className="stat-value">${totalSpend.toFixed(2)}</span>
            <span className="stat-sub">across every loop</span>
          </div>
        </div>
      )}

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

      {projects.length > 1 && (
        <div className="filter-bar">
          <div className="row" style={{ gap: 6 }}>
            {filters.map((f) => (
              <button
                key={f.key}
                type="button"
                className={`chip${filter === f.key ? ' is-active' : ''}`}
                onClick={() => {
                  setFilter(f.key);
                  store(FILTER_KEY, f.key);
                }}
              >
                {f.label} <span className="chip-count">{f.count}</span>
              </button>
            ))}
          </div>
          <div className="row" style={{ gap: 'var(--space-3)', marginLeft: 'auto' }}>
            <input
              className="filter-search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search projects"
              aria-label="Search projects"
            />
            <select
              className="filter-sort"
              value={sort}
              aria-label="Sort projects"
              onChange={(e) => {
                setSort(e.target.value as SortKey);
                store(SORT_KEY, e.target.value);
              }}
            >
              <option value="attention">Needs you first</option>
              <option value="activity">Last activity</option>
              <option value="name">Name</option>
            </select>
          </div>
        </div>
      )}

      {projectsQuery.isLoading && (
        <div className="grid-cards">
          {[0, 1, 2].map((i) => (
            <div key={i} className="card" style={{ height: 168 }}>
              <div className="skeleton loading-line" style={{ width: '50%', height: '1.1rem' }} />
              <div className="skeleton loading-line" style={{ width: '85%' }} />
              <div className="skeleton loading-line" style={{ width: '30%' }} />
            </div>
          ))}
        </div>
      )}
      {projectsQuery.isError && <p className="callout-error">{(projectsQuery.error as Error).message}</p>}
      {projects.length === 0 && !projectsQuery.isLoading && (
        <p className="muted">No projects yet — create one to start a pipeline.</p>
      )}
      {projects.length > 0 && visible.length === 0 && (
        <p className="muted">No projects match that filter.</p>
      )}

      <div className="grid-cards">
        {visible.map((p, i) => {
          const state = stateById.get(p.id);
          const loops = state ? spendByLoop(state.spend) : [];
          const totalCost = loops.reduce((sum, l) => sum + l.costUsd, 0);
          const currentLoopCost =
            state?.state?.currentLoopId
              ? (loops.find((l) => l.loopId === state.state?.currentLoopId)?.costUsd ?? 0)
              : 0;

          return (
            <motion.div
              key={p.id}
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.25, delay: Math.min(i, 8) * 0.04, ease: 'easeOut' }}
              className="card card-interactive project-card"
            >
              <div className="project-card-top">
                <Link to={`/projects/${p.id}`} className="card-title-link" style={{ minWidth: 0 }}>
                  <h3>{p.name}</h3>
                  <p className="project-card-desc">{p.description}</p>
                </Link>
                {/* Where in the cycle, at a glance — the loop is the product. */}
                <LoopRing
                  currentStage={p.currentStage}
                  currentStatus={p.currentStatus}
                  size={64}
                />
              </div>

              <div className="project-card-meta">
                <span className="mono">loop {p.currentLoop}</span>
                <span aria-hidden="true">·</span>
                <span>{p.currentStage.replace(/_/g, ' ').toLowerCase()}</span>
                {p.techStack && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="project-card-tech" title={p.techStack}>
                      {p.techStack}
                    </span>
                  </>
                )}
              </div>

              <div className="project-card-figures">
                <div>
                  <span className="stat-label">This loop</span>
                  <span className="project-card-figure mono">
                    {state ? `$${currentLoopCost.toFixed(2)}` : '—'}
                  </span>
                </div>
                <div>
                  <span className="stat-label">All loops</span>
                  <span className="project-card-figure mono">{state ? `$${totalCost.toFixed(2)}` : '—'}</span>
                </div>
                {loops.length > 1 && (
                  <Sparkline
                    values={loops.map((l) => l.costUsd)}
                    width={78}
                    height={30}
                    color="var(--accent-violet)"
                    label={`Cost per loop: ${loops.map((l) => `$${l.costUsd.toFixed(2)}`).join(', ')}`}
                  />
                )}
              </div>

              <div className="project-card-foot">
                <ProjectStatus project={p} />
                <div className="row" style={{ gap: 'var(--space-3)', marginLeft: 'auto' }}>
                  <span className="muted" style={{ fontSize: '0.72rem' }}>
                    created {formatRelative(p.createdAt)}
                  </span>
                  {p.canStartLoop && (
                    <Link to={`/submit?project=${p.id}`} className="btn btn-ghost btn-sm">
                      + Feature
                    </Link>
                  )}
                </div>
              </div>
            </motion.div>
          );
        })}
      </div>
    </div>
  );
}
