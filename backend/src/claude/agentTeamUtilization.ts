import type { AgentInvocation } from './agentInvocations.js';

export interface AgentTeamUtilization {
  proposedAgents: string[];
  /** Proposed agents that appear at least once among the invocations' subagent types. */
  invokedAgents: string[];
  /** Proposed agents never invoked. */
  unusedAgents: string[];
  /**
   * Distinct invoked subagent types that are NOT in `proposedAgents` — e.g. the
   * SDK's own built-in `general-purpose` subagent. Kept separate from
   * `unusedAgents` (which only ever names proposed agents) and never folded
   * into `utilizationRate`, since an unexpected invocation says nothing about
   * whether the *proposed* team was used.
   */
  unexpectedInvocations: string[];
  /** Counts over ALL invocations, proposed or not, keyed by subagent type. */
  invocationCounts: Record<string, number>;
  /** invokedAgents.length / proposedAgents.length; 0 (not NaN/Infinity) when proposedAgents is empty. */
  utilizationRate: number;
}

/**
 * Compares Agent Design's proposed subagent team against what an Implementation
 * run actually invoked (`claude/agentInvocations.ts`'s `extractAgentInvocations`),
 * so a human or a later stage can tell "the designed team went unused" from
 * "the designed team was exercised as intended". Pure and synchronous — no I/O,
 * no Claude calls — mirroring `agentInvocations.ts`'s own style.
 */
export function computeAgentTeamUtilization(
  proposedAgentNames: string[],
  invocations: AgentInvocation[],
): AgentTeamUtilization {
  const proposedAgents = [...proposedAgentNames];
  const proposedSet = new Set(proposedAgents);

  const invocationCounts: Record<string, number> = {};
  for (const invocation of invocations) {
    const type = invocation.subagentType;
    invocationCounts[type] = (invocationCounts[type] ?? 0) + 1;
  }

  const invokedTypes = new Set(Object.keys(invocationCounts));

  const invokedAgents = proposedAgents.filter((name) => invokedTypes.has(name));
  const unusedAgents = proposedAgents.filter((name) => !invokedTypes.has(name));
  const unexpectedInvocations = [...invokedTypes].filter((type) => !proposedSet.has(type));

  const utilizationRate = proposedAgents.length === 0 ? 0 : invokedAgents.length / proposedAgents.length;

  return {
    proposedAgents,
    invokedAgents,
    unusedAgents,
    unexpectedInvocations,
    invocationCounts,
    utilizationRate,
  };
}
