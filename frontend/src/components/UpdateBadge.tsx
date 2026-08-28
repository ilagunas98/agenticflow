import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api } from '../api/client';

/**
 * The "an update is waiting" pill in the app header.
 *
 * Polls rather than listening: the SSE bus is keyed by project id, and an
 * update concerns the server itself, not any one project. A poll is also what
 * survives the restart an update causes — the connection simply comes back.
 *
 * Renders nothing at all when there's nothing to say, so the header stays quiet
 * on an up-to-date server. A failed check is also silence: the header is not
 * the place to report that GitHub was briefly unreachable.
 */
export function UpdateBadge() {
  const { data } = useQuery({
    queryKey: ['app-update'],
    queryFn: () => api.getUpdate(),
    refetchInterval: 60_000,
    // The pill should be right shortly after the user comes back to the tab.
    refetchOnWindowFocus: true,
    retry: false,
  });

  if (!data?.available) return null;

  const blocked = data.blockers.length > 0;
  return (
    <Link
      to="/update"
      className="badge"
      title={
        blocked
          ? `${data.behind} commit${data.behind === 1 ? '' : 's'} waiting, but something is in the way — open to see what.`
          : `${data.behind} commit${data.behind === 1 ? '' : 's'} waiting on ${data.remoteName}/${data.branch}`
      }
      style={{
        textDecoration: 'none',
        color: blocked ? 'var(--status-review)' : 'var(--accent-cyan)',
        background: blocked ? 'var(--status-review-soft)' : 'rgba(34,211,238,0.1)',
        borderColor: blocked ? 'transparent' : 'rgba(34,211,238,0.25)',
      }}
    >
      <span className="badge-dot" aria-hidden />
      Update available · {data.behind}
    </Link>
  );
}
