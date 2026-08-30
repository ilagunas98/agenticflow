import { query as sdkQuery, type Options, type SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { logger } from '../utils/logger.js';
import { summarizeModelUsage, type TokenUsage } from './tokenUsage.js';

export type QueryFn = (params: {
  prompt: string;
  options?: Options;
}) => AsyncGenerator<SDKMessage, void>;

export interface RunQueryParams {
  prompt: string;
  options?: Options;
  onMessage?: (message: SDKMessage) => void;
}

export interface RunQueryResult {
  sessionId: string;
  costUsd: number;
  numTurns: number;
  /**
   * Token counts for this invocation, summed across models. Carried alongside
   * `costUsd` because cost alone can't distinguish a prompt that got cheaper
   * from one that merely hit the cache — the cache fields are what make a
   * context-efficiency change verifiable rather than asserted.
   */
  tokens: TokenUsage;
  resultText: string;
  messages: SDKMessage[];
}

export class ClaudeQueryFailedError extends Error {
  constructor(
    public readonly subtype: string,
    public readonly sessionId: string,
    details: string[],
    /**
     * A failed run still burned tokens — the SDK reports cost on the result
     * message whatever the subtype. Carried on the error so the orchestrator
     * can bill it to the ledger; a run that dies at `error_max_turns` is
     * exactly the kind that is expensive and would otherwise be invisible.
     */
    public readonly costUsd?: number,
    public readonly tokens?: TokenUsage,
  ) {
    super(`Claude query ended in ${subtype}${details.length ? `: ${details.join('; ')}` : ''}`);
    this.name = 'ClaudeQueryFailedError';
  }
}

/**
 * Thrown when a stage's run reports overall success but never called its
 * required submission tool — e.g. a mid-run rate limit that the CLI folds
 * into an ordinary assistant text turn rather than a failed result message.
 * Without this check, `client.run()` resolving was wrongly treated as proof
 * the stage produced its artifact.
 */
export class StageSubmissionMissingError extends Error {
  constructor(
    public readonly toolName: string,
    public readonly sessionId: string,
    public readonly costUsd?: number,
    public readonly tokens?: TokenUsage,
    public readonly rateLimitHint?: string,
  ) {
    super(
      `Stage ended without calling its required submission tool (${toolName}); the run reported ` +
        `success (session ${sessionId}) but never produced the stage's artifact, so it was marked ` +
        `failed instead of reaching review.` +
        (rateLimitHint ? ` Possible rate-limit signal in the transcript: "${rateLimitHint}"` : ''),
    );
    this.name = 'StageSubmissionMissingError';
  }
}

/**
 * Thin wrapper around the Agent SDK's `query()`. Takes an injectable query
 * function so tests can substitute a canned async generator of SDKMessages
 * instead of spawning the real Claude Code subprocess.
 */
export class ClaudeClient {
  constructor(private readonly queryFn: QueryFn = sdkQuery) {}

  async run(params: RunQueryParams): Promise<RunQueryResult> {
    const messages: SDKMessage[] = [];

    for await (const message of this.queryFn({ prompt: params.prompt, options: params.options })) {
      messages.push(message);
      params.onMessage?.(message);

      if (message.type === 'result') {
        if (message.subtype === 'success') {
          const tokens = summarizeModelUsage(message.modelUsage, message.usage);
          logger.info(
            {
              sessionId: message.session_id,
              costUsd: message.total_cost_usd,
              turns: message.num_turns,
              ...tokens,
            },
            'claude query completed',
          );
          return {
            sessionId: message.session_id,
            costUsd: message.total_cost_usd,
            numTurns: message.num_turns,
            tokens,
            resultText: message.result,
            messages,
          };
        }
        throw new ClaudeQueryFailedError(
          message.subtype,
          message.session_id,
          message.errors ?? [],
          message.total_cost_usd,
          summarizeModelUsage(message.modelUsage, message.usage),
        );
      }
    }

    throw new Error('Claude query stream ended without a result message');
  }
}

export const claudeClient = new ClaudeClient();
