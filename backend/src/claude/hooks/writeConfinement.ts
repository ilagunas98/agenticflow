import path from 'node:path';
import type { HookCallbackMatcher, HookEvent } from '@anthropic-ai/claude-agent-sdk';

/**
 * Tools whose input names a single file, and which therefore can be confined by
 * inspecting one path. `Bash` is deliberately absent: confining it would mean
 * parsing shell, and a denylist that looks like a jail but isn't is worse than
 * an honest gap — see `strayWriteGuard.ts`, which is the backstop for exactly
 * the escapes this hook cannot see.
 */
const FILE_PATH_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

function targetPath(toolInput: unknown): string | undefined {
  if (typeof toolInput !== 'object' || toolInput === null) return undefined;
  const input = toolInput as Record<string, unknown>;
  const raw = input.file_path ?? input.notebook_path;
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
}

/**
 * The offending absolute path when `toolName` would write outside
 * `workspaceRoot`, or `undefined` when the call is confined.
 *
 * Pure and exported for tests. A relative path is resolved against the root
 * because that root is also the stage's `cwd`, which is how the SDK resolves
 * it — so "backend/src/x.ts" is inside and "../../../backend/src/x.ts" is not.
 */
export function escapingPath(
  workspaceRoot: string,
  toolName: string,
  toolInput: unknown,
): string | undefined {
  if (!FILE_PATH_TOOLS.has(toolName)) return undefined;
  const raw = targetPath(toolInput);
  if (!raw) return undefined;

  const root = path.resolve(workspaceRoot);
  const target = path.resolve(root, raw);
  if (target === root || target.startsWith(root + path.sep)) return undefined;
  return target;
}

/**
 * A `PreToolUse` hook that denies any file write resolving outside the stage's
 * own workspace (`code/`).
 *
 * This exists because a stage runs under `bypassPermissions` with `cwd` set to
 * `code/`, but `cwd` is a default, not a boundary: an absolute path reaches
 * anywhere the server user can write. The dev copy lives *inside* the checkout
 * it is a copy of, and CLAUDE.md and the plan documents are full of absolute
 * `/home/.../claude-project-pipeline/...` paths, so an agent that resolves a
 * path absolutely lands one level too high — in the very checkout the server
 * runs from. That happened in two consecutive loops (0003 and 0004): the work
 * was real and correct, it simply landed in the parent repo, where it left the
 * tree dirty, which made `syncMirror` skip without fetching and hid the pending
 * update behind a `dirty` blocker until a human noticed.
 *
 * Hooks still fire under `bypassPermissions` (that mode skips permission
 * *prompts*, not hooks), which is what makes this a mechanism rather than
 * another convention for an agent to overlook.
 */
export function buildWriteConfinementHooks(
  workspaceRoot: string,
  onBlocked?: (toolName: string, offendingPath: string) => void,
): Partial<Record<HookEvent, HookCallbackMatcher[]>> {
  return {
    PreToolUse: [
      {
        hooks: [
          async (input) => {
            if (input.hook_event_name !== 'PreToolUse') return { continue: true };

            const offending = escapingPath(workspaceRoot, input.tool_name, input.tool_input);
            if (!offending) return { continue: true };

            onBlocked?.(input.tool_name, offending);
            return {
              hookSpecificOutput: {
                hookEventName: 'PreToolUse' as const,
                permissionDecision: 'deny' as const,
                permissionDecisionReason:
                  `Refused: ${offending} is outside this stage's workspace (${workspaceRoot}). ` +
                  `Every file you may change lives under that directory — write to it with a ` +
                  `relative path, or an absolute path beginning with it. If the file you want ` +
                  `really is outside, it belongs to a different checkout and is not yours to edit.`,
              },
            };
          },
        ],
      },
    ],
  };
}
