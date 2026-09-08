import { config } from '../config.js';
import { logger } from '../utils/logger.js';
import type { ModelProbe } from './modelProbe.js';

/**
 * The config-aware layer over `ModelProbe`: caching, single-flight, and the
 * pure predicate that decides whether a configured model is one this account
 * can actually select.
 *
 * A straight port of `planUsageService.ts`'s shape, including its posture:
 * registered only from index.ts (so the test suite, `dev:stub` and every seed
 * script can never spawn a subprocess), never throws, and unknown is never
 * treated as a refusal.
 *
 * The catalog is deliberately **never persisted to disk**. It describes the
 * account the CLI is logged into, not the project — a stale on-disk copy would
 * outlive the account change it describes and would then be worse than having
 * no catalog at all.
 */

export interface ModelCatalogRow {
  /** The identifier to pass as `model` (e.g. `opus`, `claude-fable-5[1m]`). */
  value: string;
  /** Canonical wire id this row's `value` resolves to, when the CLI reports one. */
  resolvedModel?: string;
  displayName: string;
  description: string;
}

export interface ModelCatalog {
  enabled: boolean;
  /** True only when the probe answered with at least one row. */
  available: boolean;
  models: ModelCatalogRow[];
  checkedAt: string;
  /** Served from a cached result after a failed refresh. */
  stale?: boolean;
}

export type ModelSupportVerdict =
  | { verdict: 'ok' }
  | { verdict: 'unknown' }
  | { verdict: 'unsupported'; alternatives: string[] };

/**
 * Is `model` one this account can select? Pure, no I/O, so the boundaries are
 * testable without spawning anything — the `evaluateLowCostWindow` /
 * `evaluateHighUsage` precedent.
 *
 * `unknown` is the fail-open answer and is returned whenever we have no catalog
 * to judge against. Callers must refuse on `unsupported` only.
 */
export function evaluateModelSupport(model: string, catalog: ModelCatalog): ModelSupportVerdict {
  if (!catalog.available || catalog.models.length === 0) return { verdict: 'unknown' };

  const wanted = model.trim().toLowerCase();
  const matched = catalog.models.some(
    (row) =>
      row.value.toLowerCase() === wanted ||
      (row.resolvedModel != null && row.resolvedModel.toLowerCase() === wanted),
  );
  if (matched) return { verdict: 'ok' };

  return { verdict: 'unsupported', alternatives: catalog.models.map((row) => row.value) };
}

let registered: ModelProbe | undefined;

export function registerModelProbe(probe: ModelProbe): void {
  registered = probe;
}

export function getModelProbe(): ModelProbe | undefined {
  return registered;
}

interface CacheEntry {
  result: ModelCatalog;
  at: number;
}

let cache: CacheEntry | undefined;
let inFlight: Promise<ModelCatalog> | undefined;

/** How long a cached result may still be served after a refresh fails. */
const STALE_GRACE_MS = 60 * 60_000;

export function invalidateModelCatalogCache(): void {
  cache = undefined;
}

function unavailable(): ModelCatalog {
  return {
    enabled: config.modelCatalogEnabled,
    available: false,
    models: [],
    checkedAt: new Date().toISOString(),
  };
}

async function refresh(): Promise<ModelCatalog> {
  const probe = registered;
  if (!probe) return unavailable();

  const raw = await probe.probe();
  // No probe answer, an SDK rename, a timeout, or an empty list all mean the
  // same thing to every caller: we don't know.
  if (!raw || raw.length === 0) return unavailable();

  return {
    enabled: config.modelCatalogEnabled,
    available: true,
    models: raw.map((row) => ({
      value: row.value,
      resolvedModel: row.resolvedModel,
      displayName: row.displayName,
      description: row.description,
    })),
    checkedAt: new Date().toISOString(),
  };
}

/**
 * The cached model catalog. Never throws.
 *
 * Single-flight matters as much as the TTL here: without it, three tabs hitting
 * a cold cache would spawn three CLI subprocesses at once.
 */
export async function getModelCatalog(): Promise<ModelCatalog> {
  if (!config.modelCatalogEnabled) return unavailable();

  const now = Date.now();
  if (cache && now - cache.at < config.modelCatalogTtlMs) return cache.result;
  if (inFlight) return inFlight;

  inFlight = (async () => {
    try {
      const result = await refresh();
      cache = { result, at: Date.now() };
      return result;
    } catch (err) {
      logger.debug({ err }, 'model catalog refresh failed');
      // Prefer a recent cached answer over dropping to "unknown" — the set of
      // models an account can use changes far more slowly than the TTL.
      if (cache && Date.now() - cache.at < STALE_GRACE_MS) {
        return { ...cache.result, stale: true };
      }
      return unavailable();
    } finally {
      inFlight = undefined;
    }
  })();

  return inFlight;
}
