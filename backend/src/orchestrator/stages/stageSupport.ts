import type { Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { buildWriteConfinementHooks } from '../../claude/hooks/writeConfinement.js';
import { config } from '../../config.js';
import { cacheHitRate, ZERO_TOKEN_USAGE, type TokenUsage } from '../../claude/tokenUsage.js';
import { eventBus } from '../../events/bus.js';
import type { StageRunContext } from '../orchestrator.js';

/**
 * Streams a stage's assistant output onto the per-project SSE bus as `text` and
 * `tool_use` events. Every stage does this identically, and `tool_use` in
 * particular is how the GUI shows an Implementation run delegating to a promoted
 * subagent (an `Agent`/`Task` block naming it).
 */
export function streamToEventBus(ctx: StageRunContext): (message: SDKMessage) => void {
  return (message) => {
    if (message.type !== 'assistant') return;
    for (const block of message.message.content) {
      if (block.type === 'text') {
        eventBus.publish({
          type: 'text',
          projectId: ctx.projectId,
          loopId: ctx.loopId,
          stage: ctx.stage,
          data: { text: block.text },
        });
      } else if (block.type === 'tool_use') {
        eventBus.publish({
          type: 'tool_use',
          projectId: ctx.projectId,
          loopId: ctx.loopId,
          stage: ctx.stage,
          data: { name: block.name, input: block.input },
        });
      }
    }
  };
}

/**
 * Resume options for a stage rerun. Always an explicit `resume: <sessionId>` —
 * never `continue: true`, which resolves ambiguously across the loops and stages
 * that all share `code/` as their cwd.
 */
export function resumeOptions(ctx: StageRunContext): Pick<Options, 'resume'> {
  return ctx.resumeSessionId ? { resume: ctx.resumeSessionId } : {};
}

export function publishCost(
  ctx: StageRunContext,
  result: { costUsd: number; numTurns: number; tokens?: TokenUsage },
): void {
  const tokens = result.tokens ?? ZERO_TOKEN_USAGE;
  eventBus.publish({
    type: 'cost',
    projectId: ctx.projectId,
    loopId: ctx.loopId,
    stage: ctx.stage,
    // Additive: existing consumers read costUsd/numTurns and are unaffected.
    data: {
      costUsd: result.costUsd,
      numTurns: result.numTurns,
      tokens,
      cacheHitRate: cacheHitRate(tokens),
    },
  });
}

/** Uniform trailing "…after N turn(s), $X" clause on every stage's summary line. */
export function runSuffix(result: { numTurns: number; costUsd: number }, resumed: boolean): string {
  return `after ${result.numTurns} turn(s), $${result.costUsd.toFixed(4)}${resumed ? ' (resumed session)' : ''}.`;
}

const RATE_LIMIT_HINT_PATTERN = /session limit|rate.?limit|usage limit|resets?\s+(?:at|in)?\s*\d/i;

/**
 * Best-effort, non-authoritative: scans assistant text for rate-limit-shaped
 * language purely to decorate a `StageSubmissionMissingError` message. Never
 * gates behavior anywhere — anything that needs an authoritative usage signal
 * uses the usage-probe percentage instead.
 */
export function detectRateLimitHint(messages: SDKMessage[]): string | undefined {
  for (const message of messages) {
    if (message.type !== 'assistant') continue;
    for (const block of message.message.content) {
      if (block.type === 'text' && RATE_LIMIT_HINT_PATTERN.test(block.text)) return block.text.trim();
    }
  }
  return undefined;
}

/**
 * Confines a stage's file writes to its own `code/` tree.
 *
 * Only the two stages that can write (Implementation, Bug Fix) need it —
 * Planning and Agent Design already run read-only via `disallowedTools`. `cwd`
 * alone is not a boundary: it is where relative paths start, not where absolute
 * ones stop, which is how two consecutive loops came to write their work into
 * the parent checkout instead of `code/`.
 */
export function writeConfinementOptions(ctx: StageRunContext, workspaceRoot: string): Pick<Options, 'hooks'> {
  if (!config.workspaceGuardEnabled) return {};
  return {
    hooks: buildWriteConfinementHooks(workspaceRoot, (toolName, offendingPath) => {
      eventBus.publish({
        type: 'tool_use',
        projectId: ctx.projectId,
        loopId: ctx.loopId,
        stage: ctx.stage,
        data: { name: `${toolName} (blocked: outside workspace)`, input: { path: offendingPath } },
      });
    }),
  };
}
