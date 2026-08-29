import { query, type Query, type SDKControlGetUsageResponse, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';

/**
 * Reads the Claude plan's rate-limit utilization windows — the data behind the
 * `/usage` command — so the GUI can nudge the operator when a cheap window is
 * about to expire.
 *
 * Three things make this awkward, and all three are handled defensively rather
 * than assumed away:
 *
 * 1. **The API is explicitly experimental.** It is literally named
 *    `usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET`, and the SDK
 *    docs say the name *will* change when it stabilises. So the method is
 *    looked up by name at call time and its absence is a normal "no data"
 *    answer, not an error. An SDK upgrade that renames it makes the banner
 *    quietly disappear; it must never make the route throw.
 * 2. **Control requests need streaming-input mode.** The method lives on the
 *    `Query` object, which only accepts control requests when the prompt is an
 *    async iterable. Hence the gate generator below.
 * 3. **It must not cost anything.** No `SDKUserMessage` is ever written to the
 *    subprocess, so the CLI never issues an inference request — this is a
 *    control round-trip to the usage endpoint, not a model call. What it does
 *    cost is one CLI subprocess spawn per call, which is why the service layer
 *    caches aggressively and single-flights.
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
      setTimeout(() => reject(new Error(`usage probe timed out after ${ms}ms`)), ms).unref?.(),
    ),
  ]);
}

/** The experimental method's current name. Looked up dynamically — see above. */
const USAGE_METHOD = 'usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET';

export class UsageProbe {
  /** Resolves to the raw usage response, or `undefined` for any "we can't know" outcome. */
  async probe(): Promise<SDKControlGetUsageResponse | undefined> {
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

      const fn = (q as unknown as Record<string, unknown>)[USAGE_METHOD];
      if (typeof fn !== 'function') {
        // The rename the SDK warned about has happened. Not an error.
        logger.debug({ method: USAGE_METHOD }, 'usage API not present on this SDK version');
        return undefined;
      }

      return await withTimeout(
        (fn as () => Promise<SDKControlGetUsageResponse>).call(q),
        config.usageProbeTimeoutMs,
      );
    } catch (err) {
      // debug, not warn: this is expected to break eventually, and it is
      // decoration. A warn here would cry wolf on every poll.
      logger.debug({ err }, 'usage probe failed');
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
