import { z } from 'zod';
import { STAGES, STAGE_STATUSES } from '../orchestrator/stateMachine.js';

export const stageSchema = z.enum(STAGES);
export const stageStatusSchema = z.enum(STAGE_STATUSES);

// --- Per-project git remote configuration (attach/push to GitHub etc.) ---
// Deliberately credential-free: `url` must never carry userinfo, and `tokenEnvVar`
// is only ever the NAME of a process.env var, never a token value. See
// git/remoteClient.ts's validateRemoteUrl/scrubSecrets for the enforcement side.

// `remoteName`/`branch` are passed as standalone positional argv elements by
// git/remoteClient.ts (e.g. `git remote add <name>`, `git config
// branch.<b>.remote <name>`) — a value beginning with `-` could otherwise be
// parsed by git as an option. Restrict to a safe git-ref-name-ish charset;
// remoteClient.ts re-asserts the same shape at the point argv is actually
// built, since `RemoteTarget` (its looser, pre-persistence input type) can
// bypass this schema entirely.
const GIT_REMOTE_NAME_RE = /^(?!-)[A-Za-z0-9._-]+$/;
const GIT_BRANCH_NAME_RE = /^(?!-)[A-Za-z0-9._/-]+$/;

export const gitRemoteConfigSchema = z.object({
  url: z.string().min(1),
  remoteName: z
    .string()
    .min(1)
    .regex(GIT_REMOTE_NAME_RE, 'must be a safe git remote name (letters, digits, ".", "_", "-"; cannot start with "-")')
    .default('origin'),
  /** Remote branch to publish to. Defaults to code/'s current branch at attach time. */
  branch: z
    .string()
    .min(1)
    .regex(GIT_BRANCH_NAME_RE, 'must be a safe git branch name (letters, digits, ".", "_", "/", "-"; cannot start with "-")')
    .default('main'),
  /** Push automatically when a loop closes after BUGFIX. Off by default. */
  autoPush: z.boolean().default(false),
  /** Name of a process.env var holding a PAT for https URLs. Never the token itself. */
  tokenEnvVar: z.string().min(1).optional(),
  attachedAt: z.string(),
  /** Outcome of the most recent push attempt, so the UI can show a failure the SSE event missed. */
  lastPush: z
    .object({
      at: z.string(),
      ok: z.boolean(),
      sha: z.string().optional(),
      branch: z.string().optional(),
      trigger: z.enum(['manual', 'loop_completed']).optional(),
      error: z.string().optional(),
      /**
       * Did this push actually move the remote branch? A push over an
       * already-published HEAD succeeds (`ok: true`) while publishing
       * nothing, and without this the UI can't tell the two apart. Optional
       * so `lastPush` records written before this field existed still parse.
       */
      pushed: z.boolean().optional(),
      /** Working tree had uncommitted changes, which a push never includes. */
      dirty: z.boolean().optional(),
      /**
       * The auto-commit made just before this push, when there was loose work
       * to capture. Absent when the tree was clean, auto-commit was disabled,
       * or a stage was still running.
       */
      committed: z
        .object({
          sha: z.string(),
          message: z.string(),
          fileCount: z.number().int().nonnegative(),
        })
        .optional(),
    })
    .optional(),
});
export type GitRemoteConfig = z.infer<typeof gitRemoteConfigSchema>;

export const projectSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  techStack: z.string().optional(),
  createdAt: z.string(),
  currentLoop: z.number().int().nonnegative(),
  currentStage: stageSchema,
  remote: gitRemoteConfigSchema.optional(),
});
export type Project = z.infer<typeof projectSchema>;

export const pipelineStateSchema = z.object({
  projectId: z.string(),
  currentLoopId: z.string(),
  currentStage: stageSchema,
  currentStatus: stageStatusSchema,
  activeSdkSessionRef: z
    .object({ loopId: z.string(), stage: stageSchema })
    .optional(),
  pendingReviewId: z.string().optional(),
  updatedAt: z.string(),
});
export type PipelineState = z.infer<typeof pipelineStateSchema>;

export const historyEntrySchema = z.object({
  ts: z.string(),
  loopId: z.string(),
  fromStage: stageSchema.nullable(),
  toStage: stageSchema,
  status: stageStatusSchema,
  actor: z.enum(['system', 'human', 'claude']),
  note: z.string().optional(),
});
export type HistoryEntry = z.infer<typeof historyEntrySchema>;

export const ideationSourceSchema = z.enum(['human', 'suggestion']);
export const ideationStatusSchema = z.enum(['pending', 'consumed', 'archived']);

export const ideationFrontmatterSchema = z.object({
  id: z.string(),
  source: ideationSourceSchema,
  status: ideationStatusSchema,
  createdAt: z.string(),
  title: z.string(),
  /** Set when this entry is consumed to start a loop. */
  consumedAt: z.string().optional(),
  loopId: z.string().optional(),
  /** For `source: suggestion` — the commit range the repo scan derived this from. */
  fromCommits: z.array(z.string()).optional(),
});
export type IdeationFrontmatter = z.infer<typeof ideationFrontmatterSchema>;

/** An ideation entry as served by the API: frontmatter + body + its on-disk filename. */
export const ideationEntrySchema = ideationFrontmatterSchema.extend({
  fileName: z.string(),
  body: z.string(),
});
export type IdeationEntry = z.infer<typeof ideationEntrySchema>;

export const suggestionSchema = z.object({
  title: z.string().min(1),
  body: z.string().min(1),
  rationale: z.string().min(1),
});

export const suggestionsSubmissionSchema = z.object({
  suggestions: z.array(suggestionSchema).default([]),
});
export type SuggestionsSubmission = z.infer<typeof suggestionsSubmissionSchema>;

/**
 * A commit message for the auto-commit that runs before a push. `subject` is
 * the first line; `body` is the optional rest, already newline-separated.
 */
export const commitMessageSubmissionSchema = z.object({
  subject: z.string().min(1).max(120),
  body: z.string().default(''),
});
export type CommitMessageSubmission = z.infer<typeof commitMessageSubmissionSchema>;

/**
 * Patch notes for a pending app update — a summary of the commits between the
 * running version and the incoming one. Capture-only, like the suggestions
 * submission: nothing here is a pipeline artifact, so the schema exists purely
 * to give Claude a shape to fill in.
 */
export const releaseNotesSubmissionSchema = z.object({
  summary: z.string().min(1),
  highlights: z
    .array(z.object({ title: z.string().min(1), detail: z.string().min(1) }))
    .default([]),
  breaking: z.array(z.string().min(1)).default([]),
});
export type ReleaseNotesSubmission = z.infer<typeof releaseNotesSubmissionSchema>;

/**
 * The orientation map for a project's `code/` tree. Capture-only, like the
 * suggestions and release-notes submissions: the generator renders it to
 * markdown and the store persists it, so this schema exists purely to give
 * Claude a shape to fill in.
 */
export const repoMapSubmissionSchema = z.object({
  overview: z.string().min(1),
  modules: z.array(z.object({ path: z.string().min(1), purpose: z.string().min(1) })).default([]),
  entryPoints: z.array(z.string().min(1)).default([]),
  conventions: z.array(z.string().min(1)).default([]),
  gotchas: z.array(z.string().min(1)).default([]),
});
export type RepoMapSubmission = z.infer<typeof repoMapSubmissionSchema>;

export const planSubmissionSchema = z.object({
  markdown: z.string().min(1),
  summary: z.string().min(1),
  risks: z.array(z.string()).default([]),
  openQuestions: z.array(z.string()).default([]),
});
export type PlanSubmission = z.infer<typeof planSubmissionSchema>;

export const sessionMetaSchema = z.object({
  sdkSessionId: z.string(),
  model: z.string().optional(),
  startedAt: z.string(),
  finishedAt: z.string().optional(),
  costUsd: z.number().optional(),
  numTurns: z.number().optional(),
});
export type SessionMeta = z.infer<typeof sessionMetaSchema>;

export const reviewDecisionSchema = z.object({
  status: z.enum(['approved', 'edited', 'rejected']),
  editedContent: z.string().optional(),
  notes: z.string().optional(),
  rewindTo: stageSchema.optional(),
  decidedAt: z.string(),
  decidedBy: z.string().default('local-user'),
});
export type ReviewDecision = z.infer<typeof reviewDecisionSchema>;

export const knowledgeEntrySchema = z.object({
  id: z.string(),
  loopId: z.string(),
  category: z.string(),
  title: z.string(),
  body: z.string(),
  tags: z.array(z.string()).default([]),
  createdAt: z.string(),
});
export type KnowledgeEntry = z.infer<typeof knowledgeEntrySchema>;

// --- Standard Claude Code subagent definition (.claude/agents/*.md frontmatter) ---
// This is intentionally the real subagent frontmatter shape, not an invented spec —
// see the plan's "Agent Design Stage — Output Format & Consumption" section.
export const subagentFrontmatterSchema = z.object({
  name: z
    .string()
    .regex(/^[a-z][a-z0-9-]*$/, 'must be lowercase kebab-case, e.g. "code-reviewer"'),
  description: z.string().min(1),
  tools: z.array(z.string()).optional(),
  model: z.string().optional(),
  maxTurns: z.number().int().positive().optional(),
  permissionMode: z.string().optional(),
  disallowedTools: z.array(z.string()).optional(),
  effort: z.string().optional(),
});
export type SubagentFrontmatter = z.infer<typeof subagentFrontmatterSchema>;

export const agentTeamMemberSubmissionSchema = z.object({
  name: z
    .string()
    .regex(/^[a-z][a-z0-9-]*$/, 'must be lowercase kebab-case, e.g. "code-reviewer"'),
  description: z.string().min(1),
  systemPrompt: z.string().min(1),
  tools: z.array(z.string()).optional(),
  model: z.string().optional(),
  maxTurns: z.number().int().positive().optional(),
  permissionMode: z.string().optional(),
  // App-only: shown to the human reviewer, never written into the .md file itself.
  rationale: z.string().min(1),
});
export type AgentTeamMemberSubmission = z.infer<typeof agentTeamMemberSubmissionSchema>;

export const agentTeamSubmissionSchema = z.object({
  orchestrationNotes: z.string().default(''),
  agents: z.array(agentTeamMemberSubmissionSchema).min(1),
});
export type AgentTeamSubmission = z.infer<typeof agentTeamSubmissionSchema>;

/** Mirrors each staged agent's frontmatter + rationale for the review UI, without reparsing every .md. */
export const agentTeamManifestSchema = z.object({
  orchestrationNotes: z.string().default(''),
  agents: z.array(
    agentTeamMemberSubmissionSchema.omit({ systemPrompt: true }),
  ),
});
export type AgentTeamManifest = z.infer<typeof agentTeamManifestSchema>;

export const implementationCompletionSchema = z.object({
  summary: z.string().min(1),
  knownIssues: z.array(z.string()).default([]),
  filesTouched: z.array(z.string()).default([]),
});
export type ImplementationCompletion = z.infer<typeof implementationCompletionSchema>;

export const bugfixLearningSchema = z.object({
  category: z.string().min(1),
  title: z.string().min(1),
  body: z.string().min(1),
  tags: z.array(z.string()).default([]),
});

export const bugfixSubmissionSchema = z.object({
  fixesSummary: z.string().min(1),
  learnings: z.array(bugfixLearningSchema).default([]),
});
export type BugfixSubmission = z.infer<typeof bugfixSubmissionSchema>;

// --- Task Scheduler (orchestrator/scheduler.ts) ---
// A schedule defers only the *next stage's start*; every synchronous side
// effect of a review decision (or a loop start) still runs immediately.

/**
 * `'at'` is an explicit wall-clock deadline. The two `next_*_reset` triggers
 * are tied to the Claude plan's rate-limit windows (`claude/planUsageService.ts`)
 * — but that signal is experimental and may vanish (see CLAUDE.md's "usage API
 * is experimental" note), which is exactly why `ScheduledTask.fallbackAt`
 * exists: those two trigger types must never depend solely on the probe.
 */
export const scheduleTriggerSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('at'), runAt: z.string() }),
  z.object({ type: z.literal('next_5h_reset') }),
  z.object({ type: z.literal('next_weekly_reset') }),
]);
export type ScheduleTrigger = z.infer<typeof scheduleTriggerSchema>;

/**
 * At most one per project, stored at `schedule/task.json`. Creating a new one
 * silently replaces any prior task (see `createScheduledTask`).
 */
export const scheduledTaskSchema = z.object({
  id: z.string(),
  loopId: z.string(),
  stage: stageSchema,
  trigger: scheduleTriggerSchema,
  createdAt: z.string(),
  /**
   * Set only for `next_5h_reset`/`next_weekly_reset` triggers: `createdAt` +
   * the window's nominal duration + `SCHEDULER_FALLBACK_BUFFER_MS`. `isDue`
   * treats `now >= fallbackAt` as unconditionally due, regardless of what the
   * (experimental, possibly-absent) usage probe reports — the fail-open
   * guarantee that keeps the scheduler from silently stalling forever.
   */
  fallbackAt: z.string().optional(),
  resumeIfAvailable: z.boolean().optional(),
  resume: z.boolean().optional(),
});
export type ScheduledTask = z.infer<typeof scheduledTaskSchema>;

/**
 * A reactive, consent-gated suggestion offered after a stage fails via
 * `StageSubmissionMissingError` (its submission tool never fired) while the
 * plan's usage is high — plausibly rate-limit caused. Never auto-creates a
 * `ScheduledTask`; a human must explicitly accept it via
 * `POST /:id/schedule/retry-suggestion/accept`. At most one pending per
 * project, stored at `schedule/retry-suggestion.json`, mirroring
 * `ScheduledTask`'s "creating a new one silently replaces any prior one"
 * shape.
 */
export const retryScheduleSuggestionSchema = z.object({
  id: z.string(),
  loopId: z.string(),
  stage: stageSchema,
  createdAt: z.string(),
  trigger: scheduleTriggerSchema,
  window: z.enum(['five_hour', 'seven_day']),
  utilizationPct: z.number(),
  resetsAt: z.string().nullable(),
  reason: z.string(),
});
export type RetryScheduleSuggestion = z.infer<typeof retryScheduleSuggestionSchema>;

/** Overwritten on every fire attempt (success or failure) — like `retention/log.json`. */
export const scheduleRunLogSchema = z.object({
  at: z.string(),
  ok: z.boolean(),
  taskId: z.string(),
  loopId: z.string(),
  stage: stageSchema,
  trigger: scheduleTriggerSchema,
  error: z.string().optional(),
});
export type ScheduleRunLog = z.infer<typeof scheduleRunLogSchema>;
