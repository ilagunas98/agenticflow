import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildServer } from '../src/api/server.js';
import { evaluateHighUsage, evaluateLowCostWindow, type PlanUsage } from '../src/claude/planUsageService.js';

// Covers the threshold rule behind the "cheap usage window" banner, and proves
// the route is inert without a registered probe. No probe is registered here —
// as in every test file — so this suite can never spawn a CLI subprocess.

const NOW = new Date('2026-08-29T12:00:00Z');
const THRESHOLDS = { maxUtilizationPct: 50, maxMinutesToReset: 60 };

function fiveHour(utilization: number | null, minutesFromNow: number | null) {
  return {
    five_hour: {
      utilization,
      resets_at:
        minutesFromNow === null ? null : new Date(NOW.getTime() + minutesFromNow * 60_000).toISOString(),
    },
  };
}

describe('evaluateLowCostWindow: claude/planUsageService.ts', () => {
  it('nudges when the window is barely used and about to reset', () => {
    const { lowCost, fiveHour: w } = evaluateLowCostWindow(fiveHour(20, 30), NOW, THRESHOLDS);
    expect(lowCost).toBe(true);
    expect(w?.utilization).toBe(20);
    expect(w?.minutesToReset).toBeCloseTo(30);
  });

  describe('utilization boundary', () => {
    it('is exclusive — exactly at the threshold is not "low"', () => {
      expect(evaluateLowCostWindow(fiveHour(50, 30), NOW, THRESHOLDS).lowCost).toBe(false);
    });

    it('just under the threshold is', () => {
      expect(evaluateLowCostWindow(fiveHour(49.9, 30), NOW, THRESHOLDS).lowCost).toBe(true);
    });

    it('a heavily used window never nudges, however soon it resets', () => {
      expect(evaluateLowCostWindow(fiveHour(95, 1), NOW, THRESHOLDS).lowCost).toBe(false);
    });
  });

  describe('reset-time boundary', () => {
    it('is inclusive at exactly the window', () => {
      expect(evaluateLowCostWindow(fiveHour(10, 60), NOW, THRESHOLDS).lowCost).toBe(true);
    });

    it('is false one minute beyond it', () => {
      expect(evaluateLowCostWindow(fiveHour(10, 61), NOW, THRESHOLDS).lowCost).toBe(false);
    });

    it('is false for a reset already in the past', () => {
      // A stale cached response must not produce a nudge for a window that has
      // already rolled over.
      expect(evaluateLowCostWindow(fiveHour(10, -5), NOW, THRESHOLDS).lowCost).toBe(false);
    });
  });

  describe('unknowns are never a nudge', () => {
    it('null utilization', () => {
      expect(evaluateLowCostWindow(fiveHour(null, 30), NOW, THRESHOLDS).lowCost).toBe(false);
    });

    it('null reset time', () => {
      expect(evaluateLowCostWindow(fiveHour(10, null), NOW, THRESHOLDS).lowCost).toBe(false);
    });

    it('absent five_hour window', () => {
      expect(evaluateLowCostWindow({}, NOW, THRESHOLDS).lowCost).toBe(false);
    });

    it('null rate limits entirely (API key / Bedrock / Vertex)', () => {
      expect(evaluateLowCostWindow(null, NOW, THRESHOLDS).lowCost).toBe(false);
      expect(evaluateLowCostWindow(undefined, NOW, THRESHOLDS).lowCost).toBe(false);
    });
  });

  it('honours non-default thresholds', () => {
    const strict = { maxUtilizationPct: 25, maxMinutesToReset: 30 };
    expect(evaluateLowCostWindow(fiveHour(40, 20), NOW, strict).lowCost).toBe(false);
    expect(evaluateLowCostWindow(fiveHour(10, 20), NOW, strict).lowCost).toBe(true);
  });
});

describe('evaluateHighUsage: claude/planUsageService.ts', () => {
  const THRESHOLD = 90;

  function usage(overrides: Partial<PlanUsage> = {}): PlanUsage {
    return {
      enabled: true,
      available: true,
      lowCostWindow: false,
      subscriptionType: 'pro',
      thresholds: { maxUtilizationPct: 50, maxMinutesToReset: 60 },
      checkedAt: NOW.toISOString(),
      ...overrides,
    };
  }

  it('below threshold on both windows yields no breaches', () => {
    const breaches = evaluateHighUsage(
      usage({
        fiveHour: { utilization: 50, resetsAt: null, minutesToReset: null },
        sevenDay: { utilization: 10, resetsAt: null },
      }),
      THRESHOLD,
    );
    expect(breaches).toEqual([]);
  });

  it('exactly at the threshold is a breach — inclusive, matching "90% or higher"', () => {
    const breaches = evaluateHighUsage(
      usage({ fiveHour: { utilization: 90, resetsAt: '2026-08-30T10:00:00.000Z', minutesToReset: 30 } }),
      THRESHOLD,
    );
    expect(breaches).toEqual([
      { window: 'five_hour', utilizationPct: 90, resetsAt: '2026-08-30T10:00:00.000Z' },
    ]);
  });

  it('usage.available === false yields no breaches regardless of the numbers', () => {
    const breaches = evaluateHighUsage(
      usage({
        available: false,
        fiveHour: { utilization: 99, resetsAt: null, minutesToReset: null },
        sevenDay: { utilization: 99, resetsAt: null },
      }),
      THRESHOLD,
    );
    expect(breaches).toEqual([]);
  });

  it('both windows breaching returns both', () => {
    const breaches = evaluateHighUsage(
      usage({
        fiveHour: { utilization: 95, resetsAt: '2026-08-30T10:00:00.000Z', minutesToReset: 30 },
        sevenDay: { utilization: 91, resetsAt: '2026-09-05T00:00:00.000Z' },
      }),
      THRESHOLD,
    );
    expect(breaches).toEqual([
      { window: 'five_hour', utilizationPct: 95, resetsAt: '2026-08-30T10:00:00.000Z' },
      { window: 'seven_day', utilizationPct: 91, resetsAt: '2026-09-05T00:00:00.000Z' },
    ]);
  });
});

describe('GET /api/app/usage', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildServer();
  });

  afterAll(async () => {
    await app.close();
  });

  it('is a normal 200 with nothing to show when no probe is registered', async () => {
    // The whole job of this test: the route is polled by every open tab, so an
    // unconfigured server must never make it an error — and the suite must
    // never spawn the probe's subprocess.
    const res = await app.inject({ method: 'GET', url: '/api/app/usage' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.available).toBe(false);
    expect(body.lowCostWindow).toBe(false);
    expect(body.thresholds).toEqual({ maxUtilizationPct: 50, maxMinutesToReset: 60 });
  });
});
