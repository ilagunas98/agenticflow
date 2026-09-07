import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';

const AGENT_TOOL_NAME = 'Agent';

export interface AgentInvocation {
  subagentType: string;
  description?: string;
}

/**
 * Scans a completed run's messages for `Agent` tool_use blocks — the SDK's
 * own delegation mechanism — and extracts which subagents were actually
 * invoked, in call order. This is what lets Bug Fix (or a human reviewer)
 * verify delegation happened rather than trusting the model's own prose
 * about it.
 *
 * Defensive by design: a malformed block is skipped rather than thrown on,
 * since this runs after a paid stage completes and must never turn a
 * successful run into a failure over a shape mismatch in one tool_use block.
 */
export function extractAgentInvocations(messages: SDKMessage[]): AgentInvocation[] {
  const invocations: AgentInvocation[] = [];

  for (const message of messages) {
    if (message.type !== 'assistant') continue;
    // `message.message.content` is well-typed on a real SDKMessage, but this
    // scans fixtures/adversarial input too, so a missing or non-array shape
    // is skipped rather than trusted.
    const content: unknown = (message as { message?: { content?: unknown } }).message?.content;
    if (!Array.isArray(content)) continue;

    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type !== 'tool_use' || block.name !== AGENT_TOOL_NAME) continue;

      const input = block.input as unknown;
      if (!input || typeof input !== 'object') continue;

      const { subagent_type: subagentType, description } = input as Record<string, unknown>;
      if (typeof subagentType !== 'string' || subagentType.length === 0) continue;

      invocations.push({
        subagentType,
        ...(typeof description === 'string' ? { description } : {}),
      });
    }
  }

  return invocations;
}

export interface AgentInvocationsSummary {
  count: number;
  subagents: string[];
}

/**
 * Reduces a run's recorded invocations to a small summary: total count
 * (repeats included) and the de-duplicated set of subagent names, in
 * first-invocation order. Pure and synchronous — no I/O — so it's cheap to
 * call as a side-artifact enrichment after a stage has already completed.
 */
export function summarizeAgentInvocations(invocations: AgentInvocation[]): AgentInvocationsSummary {
  const subagents: string[] = [];
  for (const inv of invocations) {
    if (!subagents.includes(inv.subagentType)) subagents.push(inv.subagentType);
  }
  return { count: invocations.length, subagents };
}
