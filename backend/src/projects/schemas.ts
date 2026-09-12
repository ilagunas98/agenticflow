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
      /**
       * Retry bookkeeping (orchestrator/remoteSync.ts's triggerRemotePush).
       * `attempts` is the 1-based attempt number this record reflects — on an
       * interim record, the attempt that just failed; on a final record, the
       * attempt that succeeded or the total attempts made before giving up.
       * `retrying` is true only on an interim record (a retryable failure
       * with attempts remaining); omitted/false on every final record.
       * `kind` mirrors git/remoteClient.ts's RemoteErrorKind and is present
       * whenever `ok` is false and the failure was classified. All optional
       * so every pre-existing lastPush record on disk still parses.
       */
      attempts: z.number().int().positive().optional(),
      retrying: z.boolean().optional(),
      kind: z
        .enum([
          'no-commits',
          'unreachable',
          'auth',
          'non-fast-forward',
          'timeout',
          'rate-limited',
          'server-error',
          'unknown',
        ])
        .optional(),
    })
    .optional(),
  /**
   * Outcome of the most recent Autonomous Mode pull-request attempt
   * (orchestrator/autonomousPullRequest.ts) — the PR counterpart to
   * `lastPush`. Overwritten by each autonomous loop's PR attempt, so a
   * human wanting a permanent per-loop record should look at that loop's
   * own `loop.json` (`LoopSummary.pullRequest`) instead. Optional so
   * pre-existing project.json files without this field still parse.
   */
  lastPullRequest: z
    .object({
      at: z.string(),
      ok: z.boolean(),
      url: z.string().optional(),
      number: z.number().optional(),
      branch: z.string(),
      base: z.string(),
      trigger: z.literal('loop_completed'),
      error: z.string().optional(),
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

export const ideationSourceSchema = z.enum(['human', 'suggestion', 'bug_hunt']);
export const ideationStatusSchema = z.enum(['pending', 'consumed', 'archived']);

/**
 * `'feature'` is every ideation entry this app has ever produced before this
 * field existed, which is exactly why it defaults rather than requires: an
 * on-disk entry with no `kind` field must keep parsing, and it should read as
 * a feature. `'bug'` entries are produced by the human bug-report form
 * (`POST /:id/ideation/bugs`) or the Bug Hunt generator
 * (`source: 'bug_hunt'`) — see contextAssembly.ts's `assemblePlanningContext`
 * for the one place `kind` changes Planning's behavior.
 */
export const ideationKindSchema = z.enum(['feature', 'bug']);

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
  /**
   * Feature vs. bug report. Defaulted (never required) so every pre-existing
   * on-disk entry without this field still parses, as a feature. Immutable
   * after creation, same as `source` — see ideationStore.ts's
   * `createIdeationEntry`/`updateIdeationEntry`.
   */
  kind: ideationKindSchema.default('feature'),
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
 * One bug report — either human-authored (`POST /:id/ideation/bugs`) or
 * produced by the Bug Hunt generator's `submit_bug_reports` tool. Modeled
 * directly on `suggestionSchema`/`suggestionsSubmissionSchema` above.
 */
export const bugReportSchema = z.object({
  title: z.string().min(1),
  description: z.string().min(1),
  trigger: z.string().min(1),
});

export const bugReportsSubmissionSchema = z.object({
  bugs: z.array(bugReportSchema).default([]),
});
export type BugReportsSubmission = z.infer<typeof bugReportsSubmissionSchema>;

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

/**
 * A rough token-usage estimate for one of the remaining stages of this loop,
 * submitted alongside the plan so Planning's own cost projection lives next to
 * the document a human is about to review. Calibration data (this project's
 * own historical per-stage averages) is supplied to Planning in its prompt;
 * this schema just gives Claude a shape to report its estimate back in.
 */
export const stageTokenEstimateSchema = z.object({
  stage: z.enum(['AGENT_DESIGN', 'IMPLEMENTATION', 'BUGFIX']),
  estimatedTokens: z.number().int().nonnegative(),
  rationale: z.string().min(1),
});
export type StageTokenEstimate = z.infer<typeof stageTokenEstimateSchema>;

/**
 * One open question a stage wants a human reviewer to weigh in on. `options`
 * is zero or more concrete answer choices the reviewer can pick from with one
 * click — empty when the question is genuinely open-ended and the reviewer
 * should type a free-text answer instead. Shared across every gate that
 * surfaces structured open questions (Planning, Agent Design, Implementation).
 */
export const openQuestionSchema = z.object({
  question: z.string().min(1),
  options: z.array(z.string().min(1)).default([]),
});
export type OpenQuestion = z.infer<typeof openQuestionSchema>;

export const planSubmissionSchema = z.object({
  markdown: z.string().min(1),
  summary: z.string().min(1),
  risks: z.array(z.string()).default([]),
  openQuestions: z.array(openQuestionSchema).default([]),
  // `.default([])` is load-bearing: existing plan.md frontmatter and every
  // existing caller that parses a plan submission without this field must
  // keep working unchanged.
  stageEstimates: z.array(stageTokenEstimateSchema).default([]),
});
export type PlanSubmission = z.infer<typeof planSubmissionSchema>;

/**
 * A PLAN_REVIEW reviewer's answer to one of Planning's `openQuestions`. Folded
 * into `plan.md`'s body on approve/edit (orchestrator.ts's
 * `mergeQuestionAnswersIntoPlan`) or into the rejection notes on reject, so a
 * resumed Planning retry sees what the reviewer said.
 */
export const questionAnswerSchema = z.object({
  question: z.string().min(1),
  answer: z.string().min(1),
});
export type QuestionAnswer = z.infer<typeof questionAnswerSchema>;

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
  /**
   * PLAN_REVIEW's reviewer answers to Planning's structured `openQuestions`.
   * Persisted here regardless of status; only a non-rejected decision also
   * folds them into `plan.md` itself (see orchestrator.ts's `applyReview`).
   */
  questionAnswers: z.array(questionAnswerSchema).optional(),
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
  /**
   * Questions a human reviewer should weigh in on before this team is
   * approved — ambiguous scope splits, risky tool grants, an alternative
   * team shape worth considering. Same shape/handling as Planning's
   * `openQuestions` (see `mergeQuestionAnswersIntoAgentTeam` in orchestrator.ts).
   */
  openQuestions: z.array(openQuestionSchema).default([]),
});
export type AgentTeamSubmission = z.infer<typeof agentTeamSubmissionSchema>;

/** Mirrors each staged agent's frontmatter + rationale for the review UI, without reparsing every .md. */
export const agentTeamManifestSchema = z.object({
  orchestrationNotes: z.string().default(''),
  agents: z.array(
    agentTeamMemberSubmissionSchema.omit({ systemPrompt: true }),
  ),
  openQuestions: z.array(openQuestionSchema).default([]),
});
export type AgentTeamManifest = z.infer<typeof agentTeamManifestSchema>;

/**
 * Computed post-hoc by the Implementation stage handler (`summarizeAgentInvocations`)
 * and spliced into completion.json after the model's own tool call — never
 * something the model reports itself, hence `.optional()` on the field that
 * embeds this below.
 */
export const agentInvocationsSummarySchema = z.object({
  count: z.number().int().nonnegative(),
  subagents: z.array(z.string()),
});
export type AgentInvocationsSummary = z.infer<typeof agentInvocationsSummarySchema>;

export const implementationCompletionSchema = z.object({
  summary: z.string().min(1),
  knownIssues: z.array(z.string()).default([]),
  filesTouched: z.array(z.string()).default([]),
  /**
   * Test-coverage/edge-case/known-gap questions a human reviewer should weigh
   * in on before this implementation is approved. Same shape/handling as
   * Planning's and Agent Design's `openQuestions`.
   */
  openQuestions: z.array(openQuestionSchema).default([]),
  /**
   * Populated by the stage handler after the model's `mark_implementation_complete`
   * call, not by the model itself — this schema also validates that tool call's
   * raw arguments, so this field MUST stay `.optional()` (never required/defaulted)
   * or every real stage invocation would fail validation before the enrichment
   * step ever runs. Also keeps pre-loop-0021 completion.json files parseable.
   */
  agentInvocationsSummary: agentInvocationsSummarySchema.optional(),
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
  /**
   * Ideation-entry ids (`idea-NNNN`) of the open bug reports this Bug Fix run
   * actually fixed, copied verbatim from the open-bug-reports list in its
   * prompt. `.default([])` rather than required on purpose: every
   * pre-loop-0030 `bugfix/report.md` on disk omits the key, and so does any
   * submission from a run that fixed no filed bug — both must keep parsing.
   * `submit_learnings`'s handler both records these in the report and (per the
   * loop-0030 reviewer's decision) auto-archives the named entries.
   */
  addressedBugIds: z.array(z.string()).default([]),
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
 * The *request-body* shape of a trigger, and the only one a route may parse.
 * Identical to `scheduleTriggerSchema` plus the two checks that are only
 * meaningful at the instant a task is created:
 *
 *   - `runAt` must be a parseable timestamp. A bare `z.string()` accepted
 *     `"whenever"`, and `isDue`'s `now >= new Date(runAt)` is `false` forever
 *     against a `NaN` date — so a typo armed a task that looked pending in the
 *     GUI and could never fire.
 *   - `runAt` must be in the future. A past timestamp is due on the very next
 *     tick, which turns "defer this" into "start it now" — the exact opposite
 *     of what the caller asked for, and it spends money doing it. A local/UTC
 *     mix-up is enough to produce one.
 *
 * Deliberately a *second* schema rather than a tightening of
 * `scheduleTriggerSchema`: that one is also how the already-persisted
 * `schedule/task.json`, `schedule/last-run.json` and
 * `schedule/retry-suggestion.json` are read back, where a `runAt` in the past
 * is the normal state of affairs (a task created for 10:00 is read at 11:00,
 * and last-run.json records the trigger of a task that has already fired).
 * Rejecting the past on read would make a fired task unreadable and an
 * already-written file un-cancellable.
 *
 * Every path that creates a task funnels through a route body that parses
 * this, so `createScheduledTask` itself needs no equivalent guard — which
 * matters, because `applyReview` calls it *after* the review is persisted, so
 * a throw there would fail the request on a decision that had already been
 * applied.
 */
export const scheduleTriggerInputSchema = scheduleTriggerSchema.superRefine((trigger, ctx) => {
  if (trigger.type !== 'at') return;
  const runAtMs = Date.parse(trigger.runAt);
  if (Number.isNaN(runAtMs)) {
    ctx.addIssue({
      code: 'custom',
      path: ['runAt'],
      message: `runAt must be an ISO-8601 timestamp; received ${JSON.stringify(trigger.runAt)}.`,
    });
    return;
  }
  if (runAtMs <= Date.now()) {
    ctx.addIssue({
      code: 'custom',
      path: ['runAt'],
      message: `runAt must be in the future; ${trigger.runAt} has already passed. Start the stage directly instead of scheduling it.`,
    });
  }
});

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
  /**
   * THE deadline this task fires on: one absolute instant, resolved once at
   * creation and never recomputed. For `at` it is `runAt`; for the two reset
   * triggers it is the window's `resets_at` as the probe reported it at
   * creation time, clamped to `fallbackAt`.
   *
   * Recording it is what makes the scheduler's predicate *monotone* — once
   * `now >= dueAt` is true it stays true, so a missed tick is caught by the
   * next one. Comparing against the *live* `resets_at` instead looked
   * equivalent and was not: that value jumps forward by a whole window at the
   * exact instant the condition would become true, so the scheduler had to
   * catch an edge that erases itself, and only ever managed it when
   * `getPlanUsage()`'s 5-minute cache happened to still hold the pre-rollover
   * value. A weekly task observed in the wild (loop-0005) sat through its own
   * reset and could only ever have fired via `fallbackAt`, six days late.
   *
   * Optional because tasks written before this field existed are still on
   * disk; `resolveDueAt` derives one for them on read.
   */
  dueAt: z.string().optional(),
  /**
   * Whether the window this task waits on was over `USAGE_HIGH_UTILIZATION_PCT`
   * when the task was created — i.e. whether the task exists *because* usage
   * was high (`maybeSuggestScheduledRetry`, the GUI's high-usage 409 escape)
   * rather than because a human deliberately chose to defer while there was
   * plenty of headroom.
   *
   * It gates the capacity signal in `evaluateDue`, and only that. Without the
   * distinction, "the window is no longer in breach" would fire *every*
   * reset-triggered task on the next tick — including one picked at 2% usage,
   * which would turn "defer this" into "start it now", the same failure the
   * past-`runAt` check refuses at the API boundary.
   */
  createdWhileConstrained: z.boolean().optional(),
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

/**
 * Overwritten on every fire attempt (success or failure) — like `retention/log.json`.
 * Also doubles as the append-only history entry shape written to
 * `schedule/runs.jsonl` (orchestrator/scheduler.ts's `appendScheduleRun`) — same
 * fields, just persisted twice: once as the latest snapshot, once as a line in
 * the log.
 */
export const scheduleRunLogSchema = z.object({
  at: z.string(),
  ok: z.boolean(),
  taskId: z.string(),
  loopId: z.string(),
  stage: stageSchema,
  trigger: scheduleTriggerSchema,
  /**
   * Which condition made the task due — the recorded deadline, or the plan's
   * usage dropping back under the high-usage threshold. Without it, a task
   * that fired at a surprising time is undiagnosable after the fact: the
   * trigger alone says what was *asked for*, not what actually tripped.
   * Optional so run logs written before this field still parse.
   */
  dueReason: z.enum(['deadline', 'capacity']).optional(),
  error: z.string().optional(),
});
export type ScheduleRunLog = z.infer<typeof scheduleRunLogSchema>;

// --- Autonomous Mode (orchestrator/autonomousMode.ts) ---
// A per-loop opt-in flag, persisted at `loops/<loopId>/autonomous.json`.
// Loop-scoped by design (sibling to the per-loop `idea.md`/`loop.json`), so it
// gets pruned for free when retention.ts removes an old loop directory.

export const autonomousModeStateSchema = z.object({
  enabled: z.boolean(),
  updatedAt: z.string(),
  updatedBy: z.enum(['human', 'system']),
});
export type AutonomousModeState = z.infer<typeof autonomousModeStateSchema>;

// --- Per-loop model picker (orchestrator/loopModel.ts) ---
// A per-loop choice of Claude model alias, persisted at `loops/<loopId>/model.json`.
// Loop-scoped by design (sibling to autonomous.json/idea.md/loop.json), so it
// gets pruned for free when retention.ts removes an old loop directory.
// 'inherit' means "no explicit model" and is never itself persisted — its
// absence from the file is the fail-closed default (mirrors Autonomous Mode's
// "absence of file means disabled" optimization).

export const LOOP_MODEL_ALIASES = ['inherit', 'haiku', 'sonnet', 'opus'] as const;
export const loopModelAliasSchema = z.enum(LOOP_MODEL_ALIASES);
export type LoopModelAlias = z.infer<typeof loopModelAliasSchema>;

export const loopModelStateSchema = z.object({
  model: loopModelAliasSchema,
  updatedAt: z.string(),
  updatedBy: z.enum(['human', 'system']),
});
export type LoopModelState = z.infer<typeof loopModelStateSchema>;
