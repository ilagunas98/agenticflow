import { describe, expect, it } from 'vitest';
import type { AgentInvocation } from '../src/claude/agentInvocations.js';
import { computeAgentTeamUtilization } from '../src/claude/agentTeamUtilization.js';

// Covers claude/agentTeamUtilization.ts — a pure, synchronous comparison of
// Agent Design's proposed team against what an Implementation run actually
// invoked. No I/O, no Claude calls.

function invocation(subagentType: string, description?: string): AgentInvocation {
  return { subagentType, ...(description ? { description } : {}) };
}

describe('computeAgentTeamUtilization', () => {
  it('reports full overlap when every proposed agent was invoked', () => {
    const proposed = ['test-writer', 'code-reviewer'];
    const invocations = [invocation('test-writer'), invocation('code-reviewer')];

    const result = computeAgentTeamUtilization(proposed, invocations);

    expect(result.proposedAgents).toEqual(['test-writer', 'code-reviewer']);
    expect(result.invokedAgents).toEqual(['test-writer', 'code-reviewer']);
    expect(result.unusedAgents).toEqual([]);
    expect(result.unexpectedInvocations).toEqual([]);
    expect(result.invocationCounts).toEqual({ 'test-writer': 1, 'code-reviewer': 1 });
    expect(result.utilizationRate).toBe(1);
  });

  it('reports partial overlap when some proposed agents were never invoked', () => {
    const proposed = ['test-writer', 'code-reviewer', 'db-migrator'];
    const invocations = [invocation('test-writer'), invocation('test-writer')];

    const result = computeAgentTeamUtilization(proposed, invocations);

    expect(result.invokedAgents).toEqual(['test-writer']);
    expect(result.unusedAgents).toEqual(['code-reviewer', 'db-migrator']);
    expect(result.unexpectedInvocations).toEqual([]);
    expect(result.invocationCounts).toEqual({ 'test-writer': 2 });
    expect(result.utilizationRate).toBeCloseTo(1 / 3);
  });

  it('reports every proposed agent as unused when there are zero invocations', () => {
    const proposed = ['test-writer', 'code-reviewer'];

    const result = computeAgentTeamUtilization(proposed, []);

    expect(result.invokedAgents).toEqual([]);
    expect(result.unusedAgents).toEqual(['test-writer', 'code-reviewer']);
    expect(result.unexpectedInvocations).toEqual([]);
    expect(result.invocationCounts).toEqual({});
    expect(result.utilizationRate).toBe(0);
  });

  it('routes an invocation naming an agent outside the proposed list to unexpectedInvocations, not unusedAgents', () => {
    const proposed = ['test-writer'];
    const invocations = [invocation('test-writer'), invocation('general-purpose')];

    const result = computeAgentTeamUtilization(proposed, invocations);

    expect(result.invokedAgents).toEqual(['test-writer']);
    expect(result.unusedAgents).toEqual([]);
    expect(result.unexpectedInvocations).toEqual(['general-purpose']);
    expect(result.invocationCounts).toEqual({ 'test-writer': 1, 'general-purpose': 1 });
    // The unexpected invocation must not affect the rate — it says nothing
    // about whether the proposed team was used.
    expect(result.utilizationRate).toBe(1);
  });

  it('reports a utilizationRate of 0 (not NaN or Infinity) when proposedAgents is empty', () => {
    const invocations = [invocation('general-purpose')];

    const result = computeAgentTeamUtilization([], invocations);

    expect(result.proposedAgents).toEqual([]);
    expect(result.invokedAgents).toEqual([]);
    expect(result.unusedAgents).toEqual([]);
    expect(result.unexpectedInvocations).toEqual(['general-purpose']);
    expect(result.utilizationRate).toBe(0);
    expect(Number.isFinite(result.utilizationRate)).toBe(true);
  });
});
