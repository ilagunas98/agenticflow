import { NavLink, useMatch } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api/client';
import {
  IconDashboard,
  IconHelp,
  IconInbox,
  IconKnowledge,
  IconOverview,
  IconReview,
  IconSpark,
  IconSchedule,
  IconUpdate,
} from './icons';

/**
 * The persistent navigation the app previously did without — every sub-page was
 * reachable only by a breadcrumb back-link.
 *
 * Two zones, because half of these destinations do not exist without a project:
 * the global zone is always present, and the project zone appears only while a
 * project is in the route. A rail that showed dead "Review" and "Ideation" links
 * on the overview page would be lying about what is clickable.
 */

interface RailItem {
  to: string;
  label: string;
  icon: React.ReactNode;
  end?: boolean;
  /** Renders an attention dot on the icon. */
  flag?: 'review' | 'update';
}

function RailLink({ item }: { item: RailItem }) {
  return (
    <NavLink
      to={item.to}
      end={item.end}
      className={({ isActive }) => `rail-link${isActive ? ' is-active' : ''}`}
      title={item.label}
      aria-label={item.label}
    >
      <span className="rail-icon">
        {item.icon}
        {item.flag && <span className={`rail-flag rail-flag-${item.flag}`} aria-hidden="true" />}
      </span>
      <span className="rail-label">{item.label}</span>
    </NavLink>
  );
}

export function NavRail() {
  // Both called unconditionally — `a ?? b` would short-circuit the second hook
  // and break the rules of hooks. `/projects/:id/*` does not match the bare
  // `/projects/:id`, so both are needed.
  const nested = useMatch('/projects/:id/*');
  const exact = useMatch('/projects/:id');
  const projectId = nested?.params.id ?? exact?.params.id;

  // Cheap: this query is already polled by the overview page, so the rail rides
  // the same cache rather than adding a request.
  const { data: projects } = useQuery({
    queryKey: ['projects'],
    queryFn: api.listProjects,
    refetchInterval: 15_000,
  });
  const { data: update } = useQuery({
    queryKey: ['app-update'],
    queryFn: () => api.getUpdate(),
    refetchInterval: 60_000,
    retry: false,
  });

  const project = projectId ? projects?.find((p) => p.id === projectId) : undefined;
  const updateWaiting = Boolean(update?.available);

  const global: RailItem[] = [
    { to: '/', label: 'Overview', icon: <IconOverview />, end: true },
    { to: '/submit', label: 'New feature', icon: <IconSpark /> },
    { to: '/schedule', label: 'Scheduled', icon: <IconSchedule /> },
    { to: '/update', label: 'Update', icon: <IconUpdate />, flag: updateWaiting ? 'update' : undefined },
    { to: '/help', label: 'Help', icon: <IconHelp /> },
  ];

  const scoped: RailItem[] = projectId
    ? [
        { to: `/projects/${projectId}`, label: 'Dashboard', icon: <IconDashboard />, end: true },
        { to: `/projects/${projectId}/ideation`, label: 'Ideation', icon: <IconInbox /> },
        {
          to: `/projects/${projectId}/review`,
          label: 'Review',
          icon: <IconReview />,
          flag: project?.awaitingReview ? 'review' : undefined,
        },
        { to: `/projects/${projectId}/knowledge`, label: 'Knowledge', icon: <IconKnowledge /> },
      ]
    : [];

  return (
    <nav className="nav-rail" aria-label="Main">
      <div className="rail-group">
        {global.map((item) => (
          <RailLink key={item.to} item={item} />
        ))}
      </div>
      {scoped.length > 0 && (
        <div className="rail-group rail-group-scoped">
          <div className="rail-group-label" title={project?.name ?? projectId}>
            {project?.name ?? 'Project'}
          </div>
          {scoped.map((item) => (
            <RailLink key={item.to} item={item} />
          ))}
        </div>
      )}
    </nav>
  );
}
