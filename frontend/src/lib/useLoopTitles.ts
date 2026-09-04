import { useQueries } from '@tanstack/react-query';
import { api } from '../api/client';

/**
 * Resolves each of `loopIds` to the feature title its idea snapshot was
 * created with (`GET /:id/loops/:loopId/idea`), for decorative display next
 * to a raw loop id — never as the loop id itself, and never gating anything.
 *
 * One cached `['loopIdea', projectId, loopId]` query per *distinct* loopId.
 * `staleTime: Infinity` because a loop's idea snapshot is immutable once the
 * loop starts (`startLoop` snapshots it precisely so later edits can't
 * retroactively change what a loop was planned against) — there is never a
 * reason to refetch. `retry: false` because a 404 here (no snapshot: pruned
 * by retention, or a loop that predates this feature) is a normal, permanent
 * outcome, not a transient failure worth retrying.
 *
 * Never throws. A loopId whose title is still loading, 404'd, or otherwise
 * errored simply maps to `undefined` — every call site already falls back to
 * showing the raw loopId in that case, so there is no loading skeleton and no
 * layout shift once titles resolve from cache.
 */
export function useLoopTitles(projectId: string, loopIds: string[]): Record<string, string | undefined> {
  const distinctLoopIds = [...new Set(loopIds)];

  const results = useQueries({
    queries: distinctLoopIds.map((loopId) => ({
      queryKey: ['loopIdea', projectId, loopId],
      queryFn: () => api.getLoopIdea(projectId, loopId),
      staleTime: Infinity,
      retry: false,
      enabled: Boolean(projectId && loopId),
    })),
  });

  const titles: Record<string, string | undefined> = {};
  distinctLoopIds.forEach((loopId, i) => {
    titles[loopId] = results[i]?.data?.title;
  });
  return titles;
}
