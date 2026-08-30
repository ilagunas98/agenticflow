import type { SDKControlGetUsageResponse } from '@anthropic-ai/claude-agent-sdk';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';
import type { UsageProbe } from './usageProbe.js';

/**
 * The config-aware layer over `UsageProbe`: caching, single-flight, and the
 * threshold rule that decides whether the GUI shows its "cheap window" nudge.
 *
 * Registered only from index.ts, like the suggestion/commit-message/release-
 * notes/repo-map generators, so the test suite and the seed scripts can never
 * spawn a subprocess for it.
 */

export interface UsageWindow {
  utilization: number | null;
  resetsAt: string | null;
  minutesToReset: number | null;
}

export interface PlanUsage {
  enabled: boolean;
  /** True only when the probe answered *and* plan rate limits apply to this auth. */
  available: boolean;
  /** The banner trigger. Computed here so the client can never drift from config. */
  lowCostWindow: boolean;
  fiveHour?: UsageWindow;
  sevenDay?: Omit<UsageWindow, 'minutesToReset'>;
  subscriptionType: string | null;
  thresholds: { maxUtilizationPct: number; maxMinutesToReset: number };
  checkedAt: string;
  /** Served from a cached result after a failed refresh. */
  stale?: boolean;
}

export interface LowCostThresholds {
  maxUtilizationPct: number;
  maxMinutesToReset: number;
}

function minutesUntil(resetsAt: string | null, now: Date): number | null {
  if (!resetsAt) return null;
  const ms = new Date(resetsAt).getTime() - now.getTime();
  return Number.isFinite(ms) ? ms / 60_000 : null;
}

/**
 * The rule: the 5-hour window is barely used *and* about to reset, i.e. there
 * is headroom that is about to evaporate. Pure and exported so the boundaries
 * are testable without spawning anything.
 *
 * Anything unknown is not a nudge — a null utilization or a missing reset time
 * means we don't know, and guessing would train the operator to ignore it.
 */
export function evaluateLowCostWindow(
  rateLimits: SDKControlGetUsageResponse['rate_limits'] | null | undefined,
  now: Date,
  thresholds: LowCostThresholds,
): { lowCost: boolean; fiveHour?: UsageWindow } {
  const window = rateLimits?.five_hour;
  if (!window) return { lowCost: false };

  const utilization = window.utilization ?? null;
  const resetsAt = window.resets_at ?? null;
  const minutesToReset = minutesUntil(resetsAt, now);

  const lowCost =
    utilization !== null &&
    utilization < thresholds.maxUtilizationPct &&
    minutesToReset !== null &&
    minutesToReset > 0 &&
    minutesToReset <= thresholds.maxMinutesToReset;

  return { lowCost, fiveHour: { utilization, resetsAt, minutesToReset } };
}

export interface HighUsageBreach {
  window: 'five_hour' | 'seven_day';
  utilizationPct: number;
  resetsAt: string | null;
}

/**
 * The reciprocal of `evaluateLowCostWindow`: is the plan's usage high enough
 * right now that a stage failure which never reached its submission tool
 * (`StageSubmissionMissingError`) is plausibly rate-limit caused? Pure and
 * shared verbatim by the scheduler's post-failure suggestion (Part B) and the
 * route-layer proactive check (Part C) — the threshold logic must never fork
 * between the two call sites.
 *
 * `usage.available === false` (probe off, absent, or answered "no rate limits
 * apply") always yields zero breaches — unknown is never treated as a breach,
 * matching `evaluateLowCostWindow`'s same posture.
 */
export function evaluateHighUsage(usage: PlanUsage, thresholdPct: number): HighUsageBreach[] {
  if (!usage.available) return [];
  const breaches: HighUsageBreach[] = [];
  if (usage.fiveHour?.utilization != null && usage.fiveHour.utilization >= thresholdPct) {
    breaches.push({
      window: 'five_hour',
      utilizationPct: usage.fiveHour.utilization,
      resetsAt: usage.fiveHour.resetsAt,
    });
  }
  if (usage.sevenDay?.utilization != null && usage.sevenDay.utilization >= thresholdPct) {
    breaches.push({
      window: 'seven_day',
      utilizationPct: usage.sevenDay.utilization,
      resetsAt: usage.sevenDay.resetsAt,
    });
  }
  return breaches;
}

let registered: UsageProbe | undefined;

export function registerUsageProbe(probe: UsageProbe): void {
  registered = probe;
}

export function getUsageProbe(): UsageProbe | undefined {
  return registered;
}

interface CacheEntry {
  result: PlanUsage;
  at: number;
}

let cache: CacheEntry | undefined;
let inFlight: Promise<PlanUsage> | undefined;

/** How long a cached result may still be served after a refresh fails. */
const STALE_GRACE_MS = 15 * 60_000;

export function invalidatePlanUsageCache(): void {
  cache = undefined;
}

function unavailable(overrides: Partial<PlanUsage> = {}): PlanUsage {
  return {
    enabled: config.usageBannerEnabled,
    available: false,
    lowCostWindow: false,
    subscriptionType: null,
    thresholds: {
      maxUtilizationPct: config.usageLowUtilizationPct,
      maxMinutesToReset: config.usageResetWindowMinutes,
    },
    checkedAt: new Date().toISOString(),
    ...overrides,
  };
}

async function refresh(): Promise<PlanUsage> {
  const probe = registered;
  if (!probe) return unavailable();

  const raw = await probe.probe();
  if (!raw || !raw.rate_limits_available) {
    // API-key, Bedrock, Vertex, or a probe that couldn't answer. Normal.
    return unavailable({ subscriptionType: raw?.subscription_type ?? null });
  }

  const now = new Date();
  const thresholds = {
    maxUtilizationPct: config.usageLowUtilizationPct,
    maxMinutesToReset: config.usageResetWindowMinutes,
  };
  const { lowCost, fiveHour } = evaluateLowCostWindow(raw.rate_limits, now, thresholds);
  const sevenDayRaw = raw.rate_limits?.seven_day;

  return {
    enabled: config.usageBannerEnabled,
    available: true,
    lowCostWindow: lowCost,
    fiveHour,
    sevenDay: sevenDayRaw
      ? {
          utilization: sevenDayRaw.utilization ?? null,
          resetsAt: sevenDayRaw.resets_at ?? null,
        }
      : undefined,
    subscriptionType: raw.subscription_type ?? null,
    thresholds,
    checkedAt: now.toISOString(),
  };
}

/**
 * The cached plan usage. Never throws — the banner is decoration, and every
 * open tab polls this.
 *
 * Single-flight matters as much as the TTL here: without it, three tabs hitting
 * a cold cache would spawn three CLI subprocesses at once.
 */
export async function getPlanUsage(): Promise<PlanUsage> {
  if (!config.usageBannerEnabled) return unavailable();

  const now = Date.now();
  if (cache && now - cache.at < config.usageCheckTtlMs) return cache.result;
  if (inFlight) return inFlight;

  inFlight = (async () => {
    try {
      const result = await refresh();
      cache = { result, at: Date.now() };
      return result;
    } catch (err) {
      logger.debug({ err }, 'plan usage refresh failed');
      // Prefer a recent cached answer over flapping the banner off and on.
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
