import { useQuery } from '@tanstack/react-query';
import { api, type ModelCatalog } from './client';

/**
 * The five-minute staleTime is the point of this hook, and so is the absence of
 * a `refetchInterval`. Which models an account can select is a per-account
 * fact, not a live signal, and every cold `getModelCatalog()` on the server
 * spawns a CLI subprocess — polling it would be a steady drip of spawns for
 * information that changes when a subscription does, i.e. almost never.
 */
export const MODEL_CATALOG_STALE_TIME_MS = 5 * 60_000;

/**
 * Shared by every `ModelChoice` mount point so the two can't drift.
 *
 * A failed or still-loading query returns `undefined`, which is exactly the
 * fail-open state `ModelChoice` treats as "offer everything" — hence no
 * `retry`/error surface here, and no `isError` for callers to branch on.
 */
export function useModelCatalog(): ModelCatalog | undefined {
  const query = useQuery({
    queryKey: ['app-models'],
    queryFn: api.getAppModels,
    staleTime: MODEL_CATALOG_STALE_TIME_MS,
  });
  return query.data;
}
