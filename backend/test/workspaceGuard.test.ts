import { describe, expect, it, vi } from 'vitest';
import type { HookInput } from '@anthropic-ai/claude-agent-sdk';
import {
  buildWriteConfinementHooks,
  escapingPath,
} from '../src/claude/hooks/writeConfinement.js';
import { newlyDirty } from '../src/orchestrator/strayWriteGuard.js';

// The real shape this guard exists for: the dev copy lives *inside* the
// checkout it is a copy of, so the parent repo is a handful of `..` away and,
// worse, is what every absolute path in CLAUDE.md and the plan docs names.
const WORKSPACE = '/srv/data/projects/p1/code';
const PARENT_FILE = '/srv/backend/src/claude/client.ts';

function preToolUse(toolName: string, toolInput: unknown): HookInput {
  return {
    hook_event_name: 'PreToolUse',
    tool_name: toolName,
    tool_input: toolInput,
    tool_use_id: 'tu-1',
  } as HookInput;
}

describe('escapingPath', () => {
  it('allows a relative path, which resolves against the workspace root', () => {
    expect(escapingPath(WORKSPACE, 'Edit', { file_path: 'backend/src/x.ts' })).toBeUndefined();
  });

  it('allows an absolute path inside the workspace', () => {
    expect(escapingPath(WORKSPACE, 'Write', { file_path: `${WORKSPACE}/backend/src/x.ts` })).toBeUndefined();
  });

  it('flags the absolute parent-checkout path that loops 0003 and 0004 actually wrote to', () => {
    expect(escapingPath(WORKSPACE, 'Edit', { file_path: PARENT_FILE })).toBe(PARENT_FILE);
  });

  it('flags a traversal escape', () => {
    expect(escapingPath(WORKSPACE, 'Edit', { file_path: '../../../../backend/src/x.ts' })).toBe(
      '/srv/backend/src/x.ts',
    );
  });

  it('is not fooled by a sibling directory sharing the root as a string prefix', () => {
    expect(escapingPath(WORKSPACE, 'Write', { file_path: '/srv/data/projects/p1/code-backup/x.ts' })).toBe(
      '/srv/data/projects/p1/code-backup/x.ts',
    );
  });

  it('covers NotebookEdit, which names its path differently', () => {
    expect(escapingPath(WORKSPACE, 'NotebookEdit', { notebook_path: '/srv/n.ipynb' })).toBe('/srv/n.ipynb');
  });

  it('ignores tools it cannot confine, rather than pretending to', () => {
    // Bash is the honest gap this hook does not claim to close; strayWriteGuard
    // is the backstop for it.
    expect(escapingPath(WORKSPACE, 'Bash', { command: `echo x > ${PARENT_FILE}` })).toBeUndefined();
    expect(escapingPath(WORKSPACE, 'Read', { file_path: PARENT_FILE })).toBeUndefined();
  });
});

describe('buildWriteConfinementHooks', () => {
  const callback = (onBlocked?: (t: string, p: string) => void) => {
    const hooks = buildWriteConfinementHooks(WORKSPACE, onBlocked);
    const cb = hooks.PreToolUse?.[0]?.hooks[0];
    if (!cb) throw new Error('no PreToolUse hook registered');
    return cb;
  };

  const invoke = async (cb: ReturnType<typeof callback>, input: HookInput) =>
    cb(input, 'tu-1', { signal: new AbortController().signal });

  it('denies an escaping write and explains where the stage may write', async () => {
    const onBlocked = vi.fn();
    const out = await invoke(callback(onBlocked), preToolUse('Edit', { file_path: PARENT_FILE }));

    expect(out).toMatchObject({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' },
    });
    const reason = (out as { hookSpecificOutput: { permissionDecisionReason: string } })
      .hookSpecificOutput.permissionDecisionReason;
    expect(reason).toContain(PARENT_FILE);
    expect(reason).toContain(WORKSPACE);
    expect(onBlocked).toHaveBeenCalledWith('Edit', PARENT_FILE);
  });

  it('lets a confined write through untouched', async () => {
    const onBlocked = vi.fn();
    const out = await invoke(callback(onBlocked), preToolUse('Write', { file_path: 'backend/src/x.ts' }));

    expect(out).toEqual({ continue: true });
    expect(onBlocked).not.toHaveBeenCalled();
  });

  it('ignores non-PreToolUse events', async () => {
    const out = await invoke(callback(), { hook_event_name: 'SessionStart' } as HookInput);
    expect(out).toEqual({ continue: true });
  });
});

describe('newlyDirty', () => {
  it("reports only what the stage added, never the operator's pre-existing work", () => {
    expect(newlyDirty(['a.ts'], ['a.ts', 'b.ts'])).toEqual(['b.ts']);
  });

  it('is empty when the stage changed nothing outside its workspace', () => {
    expect(newlyDirty(['a.ts'], ['a.ts'])).toEqual([]);
  });

  it('does not report a path that stopped being dirty', () => {
    expect(newlyDirty(['a.ts', 'b.ts'], ['a.ts'])).toEqual([]);
  });
});
