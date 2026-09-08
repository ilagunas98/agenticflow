import {
  query,
  type ModelInfo,
  type Query,
  type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';

/**
 * Asks the CLI which models this account can actually select — the data behind
 * the `/model` picker — so the GUI's per-loop model chooser can be populated
 * from reality rather than a hardcoded list, and so an explicitly configured
 * model that this account cannot use can be named as such before a stage runs.
 *
 * This is a near-exact structural port of `usageProbe.ts`, and for the same
 * three reasons:
 *
 * 1. **The method is looked up by name at call time.** `Query.supportedModels()`
 *    is documented, not experimental, but the whole point of the dynamic lookup
 *    is that an SDK rename must degrade to "we don't know" rather than to a
 *    pipeline outage. Absence is logged at `debug`, never `warn`.
 * 2. **Control requests need streaming-input mode.** The method lives on the
 *    `Query` object, which only accepts control requests when the prompt is an
 *    async iterable. Hence the gate generator below.
 * 3. **It must not cost anything.** No `SDKUserMessage` is ever written to the
 *    subprocess, so the CLI never issues an inference request — this is a
 *    control round-trip, not a model call. What it does cost is one CLI
 *    subprocess spawn per call, which is why `modelCatalog.ts` caches
 *    aggressively (30-minute TTL) and single-flights.
 *
 * Everything here fails open: every failure path returns `undefined`, which the
 * catalog turns into `available: false`, which the predicate turns into
 * `unknown`, which every caller treats as "proceed".
 */

/**
 * A prompt that never yields and never returns until released.
 *
 * It must not simply be empty: the SDK ends its input loop with `endInput()` as
 * soon as the iterable finishes, which closes stdin and races the CLI's
 * shutdown against our in-flight control request. Holding the generator open
 * until `finally` keeps the subprocess alive long enough to answer.
 */
async function* gatedInput(gate: Promise<void>): AsyncGenerator<SDKUserMessage> {
  await gate;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) =>
      setTimeout(() => reject(new Error(`model probe timed out after ${ms}ms`)), ms).unref?.(),
    ),
  ]);
}

/** The method's current name on `Query`. Looked up dynamically — see above. */
const MODELS_METHOD = 'supportedModels';

export class ModelProbe {
  /** Resolves to the raw model rows, or `undefined` for any "we can't know" outcome. */
  async probe(): Promise<ModelInfo[] | undefined> {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    let q: Query | undefined;
    try {
      q = query({
        prompt: gatedInput(gate),
        options: {
          // The repo root already has a transcript directory, so probing from
          // here adds no new orphan under ~/.claude/projects.
          cwd: process.cwd(),
          // This session never reasons about anything; load no settings, no
          // CLAUDE.md, no memory.
          settingSources: [],
          maxTurns: 1,
        },
      });

      const fn = (q as unknown as Record<string, unknown>)[MODELS_METHOD];
      if (typeof fn !== 'function') {
        // An SDK rename. Not an error — the catalog degrades to "unknown".
        logger.debug({ method: MODELS_METHOD }, 'model list API not present on this SDK version');
        return undefined;
      }

      return await withTimeout(
        (fn as () => Promise<ModelInfo[]>).call(q),
        config.modelProbeTimeoutMs,
      );
    } catch (err) {
      // debug, not warn: this is best-effort and every caller fails open. A
      // warn here would cry wolf on every cache miss.
      logger.debug({ err }, 'model probe failed');
      return undefined;
    } finally {
      release();
      try {
        q?.close?.();
      } catch {
        // Nothing useful to do if teardown fails.
      }
    }
  }
}
