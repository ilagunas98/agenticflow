import type { ModelInfo } from '@anthropic-ai/claude-agent-sdk';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildServer } from '../src/api/server.js';
import {
  evaluateModelSupport,
  getModelCatalog,
  getModelProbe,
  invalidateModelCatalogCache,
  registerModelProbe,
  type ModelCatalog,
  type ModelCatalogRow,
} from '../src/claude/modelCatalog.js';
import type { ModelProbe } from '../src/claude/modelProbe.js';
import { config } from '../src/config.js';

/**
 * claude/modelCatalog.ts — the pure support predicate plus the caching /
 * single-flight / fail-open layer over `ModelProbe`.
 *
 * **No real `ModelProbe` is ever registered here.** Every case below uses a
 * plain object with a counting `probe()`, so this file can never spawn a CLI
 * subprocess — the same posture planUsage.test.ts takes toward `UsageProbe`.
 *
 * There is no `unregisterModelProbe` (no `register*` seam in this codebase has
 * one), so the module-level slot is reset by registering `undefined` through
 * it — the pattern repoMap.test.ts and suggestionGenerator.test.ts already use.
 * That reset plus `invalidateModelCatalogCache()` runs before *and* after every
 * test, so neither a probe nor a cached catalog can leak between cases here or
 * into the always-200 route assertions at the bottom.
 */

const ROWS: ModelInfo[] = [
  {
    value: 'opus',
    resolvedModel: 'claude-opus-5',
    displayName: 'Opus',
    description: 'Most capable.',
  } as ModelInfo,
  {
    value: 'sonnet',
    resolvedModel: 'claude-sonnet-5',
    displayName: 'Sonnet',
    description: 'Balanced.',
  } as ModelInfo,
  { value: 'haiku', displayName: 'Haiku', description: 'Fastest.' } as ModelInfo,
];

interface FakeProbe {
  calls: number;
  probe: () => Promise<ModelInfo[] | undefined>;
}

/** A counting stand-in for ModelProbe. Never spawns anything. */
function fakeProbe(impl: () => Promise<ModelInfo[] | undefined>): FakeProbe {
  const p: FakeProbe = {
    calls: 0,
    probe: async () => {
      p.calls += 1;
      return impl();
    },
  };
  return p;
}

function register(probe: FakeProbe): void {
  registerModelProbe(probe as unknown as ModelProbe);
}

/** Reset the DI slot — see the file header. */
function unregister(): void {
  registerModelProbe(undefined as unknown as ModelProbe);
}

function catalogOf(models: ModelCatalogRow[], overrides: Partial<ModelCatalog> = {}): ModelCatalog {
  return {
    enabled: true,
    available: models.length > 0,
    models,
    checkedAt: '2026-09-08T00:00:00.000Z',
    ...overrides,
  };
}

const CATALOG = catalogOf([
  { value: 'opus', resolvedModel: 'claude-opus-5', displayName: 'Opus', description: 'Most capable.' },
  { value: 'sonnet', resolvedModel: 'claude-sonnet-5', displayName: 'Sonnet', description: 'Balanced.' },
  { value: 'haiku', displayName: 'Haiku', description: 'Fastest.' },
]);

beforeEach(() => {
  unregister();
  invalidateModelCatalogCache();
});

afterEach(() => {
  vi.restoreAllMocks();
  unregister();
  invalidateModelCatalogCache();
});

describe('evaluateModelSupport: the pure predicate', () => {
  it('matches an alias exactly on `value`', () => {
    expect(evaluateModelSupport('sonnet', CATALOG)).toEqual({ verdict: 'ok' });
  });

  it('matches a canonical wire id on `resolvedModel`', () => {
    // A persisted explicit id must resolve against the alias row that covers
    // it, or every operator who pinned a wire id would be refused.
    expect(evaluateModelSupport('claude-opus-5', CATALOG)).toEqual({ verdict: 'ok' });
  });

  it('matches case-insensitively, and ignores surrounding whitespace', () => {
    expect(evaluateModelSupport('OPUS', CATALOG)).toEqual({ verdict: 'ok' });
    expect(evaluateModelSupport('  Claude-Opus-5 ', CATALOG)).toEqual({ verdict: 'ok' });
  });

  it('matches a row that carries no resolvedModel at all', () => {
    expect(evaluateModelSupport('haiku', CATALOG)).toEqual({ verdict: 'ok' });
  });

  it('reports `unsupported` with every alternative, in catalog order', () => {
    const verdict = evaluateModelSupport('gpt-9', CATALOG);
    expect(verdict).toEqual({ verdict: 'unsupported', alternatives: ['opus', 'sonnet', 'haiku'] });
    // Order is the catalog's own, not sorted — it is what the 409 message
    // lists back to the operator.
    expect(verdict.verdict === 'unsupported' && verdict.alternatives).toEqual([
      'opus',
      'sonnet',
      'haiku',
    ]);
  });

  it('answers `unknown` — never `unsupported` — for an empty model list', () => {
    expect(evaluateModelSupport('opus', catalogOf([], { available: true }))).toEqual({
      verdict: 'unknown',
    });
  });

  it('answers `unknown` when the catalog is unavailable, whatever rows it carries', () => {
    // The fail-open rule: no catalog to judge against is never a refusal.
    expect(evaluateModelSupport('gpt-9', { ...CATALOG, available: false })).toEqual({
      verdict: 'unknown',
    });
  });
});

describe('getModelCatalog: caching, single-flight and fail-open', () => {
  it('reports available:false with an empty list when no probe is registered', async () => {
    expect(getModelProbe()).toBeUndefined();

    const result = await getModelCatalog();

    expect(result.available).toBe(false);
    expect(result.models).toEqual([]);
    expect(result.enabled).toBe(config.modelCatalogEnabled);
    expect(typeof result.checkedAt).toBe('string');
  });

  it('maps the probe rows through, preserving resolvedModel when present and omitting it when not', async () => {
    register(fakeProbe(async () => ROWS));

    const result = await getModelCatalog();

    expect(result.available).toBe(true);
    expect(result.models.map((m) => m.value)).toEqual(['opus', 'sonnet', 'haiku']);
    // Non-null assertions rather than `?.`: the line above pins the array to
    // exactly three elements, and `?.` would let a missing element pass the
    // `toBeUndefined()` check vacuously.
    expect(result.models[0]!.resolvedModel).toBe('claude-opus-5');
    expect(result.models[2]!.resolvedModel).toBeUndefined();
  });

  it('treats an undefined or empty probe answer as "we do not know", not as an empty account', async () => {
    register(fakeProbe(async () => undefined));
    expect((await getModelCatalog()).available).toBe(false);

    invalidateModelCatalogCache();
    register(fakeProbe(async () => []));
    expect((await getModelCatalog()).available).toBe(false);
  });

  it('serves a second call inside the TTL from cache without re-probing', async () => {
    const probe = fakeProbe(async () => ROWS);
    register(probe);

    const first = await getModelCatalog();
    const second = await getModelCatalog();

    expect(probe.calls).toBe(1);
    // Not merely equal — the very same cached object.
    expect(second).toBe(first);
  });

  it('re-probes once the TTL has elapsed', async () => {
    let nowMs = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => nowMs);

    const probe = fakeProbe(async () => ROWS);
    register(probe);

    await getModelCatalog();
    expect(probe.calls).toBe(1);

    nowMs += config.modelCatalogTtlMs + 1;
    await getModelCatalog();
    expect(probe.calls).toBe(2);
  });

  it('single-flights concurrent cold calls: two callers, one probe', async () => {
    // Without this, three tabs opening the model picker at once would spawn
    // three CLI subprocesses.
    let release!: (rows: ModelInfo[]) => void;
    const gate = new Promise<ModelInfo[]>((resolve) => {
      release = resolve;
    });
    const probe = fakeProbe(() => gate);
    register(probe);

    const a = getModelCatalog();
    const b = getModelCatalog();
    release(ROWS);
    const [ra, rb] = await Promise.all([a, b]);

    expect(probe.calls).toBe(1);
    expect(ra).toBe(rb);
    expect(ra.available).toBe(true);
  });

  it('never throws when the probe throws — it answers available:false', async () => {
    register(fakeProbe(async () => Promise.reject(new Error('probe blew up'))));

    const result = await getModelCatalog();

    expect(result.available).toBe(false);
    expect(result.models).toEqual([]);
  });

  it('clears the single-flight guard after a failure, so the next call probes again', async () => {
    const probe = fakeProbe(async () => Promise.reject(new Error('probe blew up')));
    register(probe);

    await getModelCatalog();
    await getModelCatalog();

    expect(probe.calls).toBe(2);
  });

  it('serves a recent cached answer, marked stale, after a failed refresh', async () => {
    // The stale grace is one hour, which only exceeds the TTL while the TTL is
    // shorter than that. Pin the assumption rather than letting a config
    // change turn this case into a silent no-op.
    expect(config.modelCatalogTtlMs).toBeLessThan(60 * 60_000);

    let nowMs = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => nowMs);

    const good = fakeProbe(async () => ROWS);
    register(good);
    const fresh = await getModelCatalog();
    expect(fresh.available).toBe(true);
    expect(fresh.stale).toBeUndefined();

    const bad = fakeProbe(async () => Promise.reject(new Error('CLI gone')));
    register(bad);
    nowMs += config.modelCatalogTtlMs + 1;

    const stale = await getModelCatalog();

    expect(bad.calls).toBe(1);
    expect(stale.available).toBe(true);
    expect(stale.stale).toBe(true);
    expect(stale.models.map((m) => m.value)).toEqual(['opus', 'sonnet', 'haiku']);
  });

  it('drops a cached answer once it is past the stale grace', async () => {
    let nowMs = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => nowMs);

    register(fakeProbe(async () => ROWS));
    expect((await getModelCatalog()).available).toBe(true);

    register(fakeProbe(async () => Promise.reject(new Error('CLI gone'))));
    nowMs += 2 * 60 * 60_000; // well past the one-hour grace

    const result = await getModelCatalog();

    expect(result.available).toBe(false);
    expect(result.stale).toBeUndefined();
    expect(result.models).toEqual([]);
  });
});

describe('GET /api/app/models', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildServer();
  });

  afterAll(async () => {
    await app.close();
  });

  it('is a normal 200 with nothing to show when no probe is registered', async () => {
    // Same contract as GET /api/app/usage: every tab with a model picker on it
    // may poll this, so an unconfigured server (or `dev:stub`, or an SDK
    // rename) must answer "nothing to show" rather than an error the client
    // has to handle. The picker fails open on `available: false`.
    expect(getModelProbe()).toBeUndefined();

    const res = await app.inject({ method: 'GET', url: '/api/app/models' });

    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.available).toBe(false);
    expect(body.models).toEqual([]);
    expect(body.enabled).toBe(config.modelCatalogEnabled);
    expect(typeof body.checkedAt).toBe('string');
  });
});
