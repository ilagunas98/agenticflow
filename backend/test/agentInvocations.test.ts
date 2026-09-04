import { describe, expect, it } from 'vitest';
import { extractAgentInvocations, type AgentInvocation } from '../src/claude/agentInvocations.js';

// Covers claude/agentInvocations.ts — a pure, synchronous scan over already-
// collected SDKMessage[] for Agent tool_use blocks. No I/O, no Claude calls.

// --- Message-building helper, mirroring commitMessageGenerator.test.ts / suggestionGenerator.test.ts ---

function assistantToolUse(sessionId: string, toolName: string, input: unknown) {
  return {
    type: 'assistant',
    session_id: sessionId,
    parent_tool_use_id: null,
    uuid: `msg-${toolName}`,
    message: {
      id: `msg-${toolName}`,
      role: 'assistant',
      model: 'claude-test',
      content: [{ type: 'tool_use', id: `tool-${toolName}`, name: toolName, input }],
      stop_reason: 'tool_use',
      usage: {},
    },
  } as any;
}

function assistantText(sessionId: string, text: string) {
  return {
    type: 'assistant',
    session_id: sessionId,
    parent_tool_use_id: null,
    uuid: `msg-text-${sessionId}`,
    message: {
      id: `msg-text-${sessionId}`,
      role: 'assistant',
      model: 'claude-test',
      content: [{ type: 'text', text }],
      stop_reason: 'end_turn',
      usage: {},
    },
  } as any;
}

describe('extractAgentInvocations', () => {
  it('returns [] when there are no tool_use blocks at all', () => {
    const messages = [assistantText('s1', 'Just thinking out loud.')];
    expect(extractAgentInvocations(messages)).toEqual([]);
  });

  it('returns [] when there are no assistant messages', () => {
    const messages = [
      { type: 'system', subtype: 'init', session_id: 's1' } as any,
      { type: 'result', subtype: 'success', session_id: 's1' } as any,
    ];
    expect(extractAgentInvocations(messages)).toEqual([]);
  });

  it('captures a single Agent tool_use block', () => {
    const messages = [
      assistantToolUse('s1', 'Agent', { subagent_type: 'test-writer', description: 'build the thing' }),
    ];
    const result: AgentInvocation[] = extractAgentInvocations(messages);
    expect(result).toEqual([{ subagentType: 'test-writer', description: 'build the thing' }]);
  });

  it('preserves call order across multiple assistant messages', () => {
    const messages = [
      assistantToolUse('s1', 'Agent', { subagent_type: 'test-writer', description: 'first' }),
      assistantText('s1', 'Now the second one.'),
      assistantToolUse('s1', 'Agent', { subagent_type: 'code-reviewer', description: 'second' }),
      assistantToolUse('s1', 'Agent', { subagent_type: 'test-writer', description: 'third' }),
    ];
    expect(extractAgentInvocations(messages)).toEqual([
      { subagentType: 'test-writer', description: 'first' },
      { subagentType: 'code-reviewer', description: 'second' },
      { subagentType: 'test-writer', description: 'third' },
    ]);
  });

  it('ignores non-Agent tool_use blocks interleaved with Agent calls', () => {
    const messages = [
      assistantToolUse('s1', 'Read', { file_path: '/tmp/foo.txt' }),
      assistantToolUse('s1', 'Agent', { subagent_type: 'test-writer', description: 'build the thing' }),
      assistantToolUse('s1', 'Write', { file_path: '/tmp/bar.txt', content: 'hi' }),
      assistantToolUse('s1', 'Bash', { command: 'npm test' }),
    ];
    expect(extractAgentInvocations(messages)).toEqual([
      { subagentType: 'test-writer', description: 'build the thing' },
    ]);
  });

  it('skips an Agent block missing subagent_type, without throwing', () => {
    const messages = [assistantToolUse('s1', 'Agent', { description: 'no subagent_type here' })];
    expect(() => extractAgentInvocations(messages)).not.toThrow();
    expect(extractAgentInvocations(messages)).toEqual([]);
  });

  it('skips an Agent block whose subagent_type is not a string, without throwing', () => {
    const messages = [assistantToolUse('s1', 'Agent', { subagent_type: 42 })];
    expect(() => extractAgentInvocations(messages)).not.toThrow();
    expect(extractAgentInvocations(messages)).toEqual([]);
  });

  it('skips an Agent block whose input is missing or null, without throwing', () => {
    const messages = [
      assistantToolUse('s1', 'Agent', null),
      assistantToolUse('s1', 'Agent', undefined),
    ];
    expect(() => extractAgentInvocations(messages)).not.toThrow();
    expect(extractAgentInvocations(messages)).toEqual([]);
  });

  it('skips only the malformed entry when other Agent blocks in the same run are valid', () => {
    const messages = [
      assistantToolUse('s1', 'Agent', { subagent_type: 'test-writer', description: 'valid one' }),
      assistantToolUse('s1', 'Agent', { subagent_type: 99 }),
      assistantToolUse('s1', 'Agent', { description: 'no type' }),
      assistantToolUse('s1', 'Agent', { subagent_type: 'code-reviewer' }),
    ];
    expect(extractAgentInvocations(messages)).toEqual([
      { subagentType: 'test-writer', description: 'valid one' },
      { subagentType: 'code-reviewer' },
    ]);
  });

  it('never throws regardless of malformed input, worst case returning []', () => {
    const messages = [
      { type: 'assistant', session_id: 's1', message: { content: 'not-an-array' } } as any,
      { type: 'assistant', session_id: 's1', message: {} } as any,
      { type: 'assistant', session_id: 's1' } as any,
    ];
    expect(() => extractAgentInvocations(messages)).not.toThrow();
  });
});
