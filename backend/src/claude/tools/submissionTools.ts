import fs from 'node:fs/promises';
import path from 'node:path';
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import * as paths from '../../projects/paths.js';
import {
  agentTeamManifestSchema,
  agentTeamSubmissionSchema,
  bugfixSubmissionSchema,
  bugReportsSubmissionSchema,
  type BugReportsSubmission,
  implementationCompletionSchema,
  planSubmissionSchema,
  stageTokenEstimateSchema,
  commitMessageSubmissionSchema,
  type CommitMessageSubmission,
  releaseNotesSubmissionSchema,
  repoMapSubmissionSchema,
  type ReleaseNotesSubmission,
  type RepoMapSubmission,
  suggestionsSubmissionSchema,
  type SuggestionsSubmission,
} from '../../projects/schemas.js';
import {
  getIdeationEntry,
  IdeationEntryNotFoundError,
  updateIdeationEntry,
} from '../../projects/ideationStore.js';
import { writeFrontmatterDoc } from '../../utils/markdown.js';
import { logger } from '../../utils/logger.js';
import { appendKnowledgeEntries } from '../../knowledge/knowledgeStore.js';
import { renderSubagentFile, subagentFileName } from '../subagentFiles.js';

export const SUBMISSIONS_SERVER_NAME = 'submissions';

export const SUBMIT_PLAN_TOOL = 'submit_plan';
export const SUBMIT_AGENT_TEAM_TOOL = 'submit_agent_team';
export const MARK_IMPLEMENTATION_COMPLETE_TOOL = 'mark_implementation_complete';
export const SUBMIT_LEARNINGS_TOOL = 'submit_learnings';
export const SUBMIT_SUGGESTIONS_TOOL = 'submit_suggestions';
export const SUBMIT_BUG_REPORTS_TOOL = 'submit_bug_reports';
export const SUBMIT_COMMIT_MESSAGE_TOOL = 'submit_commit_message';
export const SUBMIT_RELEASE_NOTES_TOOL = 'submit_release_notes';
export const SUBMIT_REPO_MAP_TOOL = 'submit_repo_map';

/** MCP tool names are namespaced as mcp__<serverName>__<toolName> when Claude calls them. */
const mcpName = (toolName: string) => `mcp__${SUBMISSIONS_SERVER_NAME}__${toolName}`;

export const SUBMIT_PLAN_MCP_NAME = mcpName(SUBMIT_PLAN_TOOL);
export const SUBMIT_AGENT_TEAM_MCP_NAME = mcpName(SUBMIT_AGENT_TEAM_TOOL);
export const MARK_IMPLEMENTATION_COMPLETE_MCP_NAME = mcpName(MARK_IMPLEMENTATION_COMPLETE_TOOL);
export const SUBMIT_LEARNINGS_MCP_NAME = mcpName(SUBMIT_LEARNINGS_TOOL);
export const SUBMIT_SUGGESTIONS_MCP_NAME = mcpName(SUBMIT_SUGGESTIONS_TOOL);
export const SUBMIT_BUG_REPORTS_MCP_NAME = mcpName(SUBMIT_BUG_REPORTS_TOOL);
export const SUBMIT_COMMIT_MESSAGE_MCP_NAME = mcpName(SUBMIT_COMMIT_MESSAGE_TOOL);
export const SUBMIT_RELEASE_NOTES_MCP_NAME = mcpName(SUBMIT_RELEASE_NOTES_TOOL);
export const SUBMIT_REPO_MAP_MCP_NAME = mcpName(SUBMIT_REPO_MAP_TOOL);

export interface SubmissionContext {
  projectId: string;
  loopId: string;
}

/**
 * A pipeline-gate submission server pairs its MCP server with a way to check,
 * after the run ends, whether the gate tool actually fired — a stage handler
 * resolving without this having flipped means the run never produced its
 * artifact, even if the SDK reported overall success.
 */
export interface SubmissionServerHandle {
  server: ReturnType<typeof createSdkMcpServer>;
  wasSubmitted: () => boolean;
}

/**
 * Builds the Planning stage's submissions MCP server (just `submit_plan`) —
 * this stage's only permitted MCP tool alongside its read-only filesystem tools.
 */
export function buildSubmissionsServer(ctx: SubmissionContext): SubmissionServerHandle {
  let submitted = false;
  const submitPlan = tool(
    SUBMIT_PLAN_TOOL,
    'Submit the finished project plan. Call this exactly once, when the plan is complete. ' +
      'This is the ONLY way to end the Planning stage.',
    {
      markdown: z.string().min(1).describe('The full plan, as Markdown.'),
      summary: z.string().min(1).describe('One or two sentence summary of the plan for a status view.'),
      risks: z.array(z.string()).default([]).describe('Key risks or open concerns with this plan.'),
      openQuestions: z
        .array(
          z.object({
            question: z.string().min(1).describe('The question needing a human answer.'),
            options: z
              .array(z.string().min(1))
              .default([])
              .describe(
                'Zero or more concrete answer choices the reviewer can pick from with one click. Leave empty for a genuinely open-ended question — the reviewer can always type a free-text answer instead.',
              ),
          }),
        )
        .default([])
        .describe('Questions a human reviewer should weigh in on before this plan is approved.'),
      stageEstimates: z
        .array(
          z.object({
            stage: stageTokenEstimateSchema.shape.stage.describe(
              'Which remaining stage this estimate is for.',
            ),
            estimatedTokens: z
              .number()
              .int()
              .nonnegative()
              .describe('Rough total tokens — input + output + cache — for one run of this stage.'),
            rationale: z.string().min(1).describe('One sentence: scope, file count, complexity.'),
          }),
        )
        .default([])
        .describe(
          'Your estimate of remaining-stage token usage for this loop (AGENT_DESIGN, IMPLEMENTATION, BUGFIX), ' +
            'calibrated against any historical per-stage figures you were given.',
        ),
    },
    async (args) => {
      const submission = planSubmissionSchema.parse(args);
      await fs.mkdir(paths.planDir(ctx.projectId, ctx.loopId), { recursive: true });
      const doc = writeFrontmatterDoc(
        {
          loopId: ctx.loopId,
          summary: submission.summary,
          risks: submission.risks,
          openQuestions: submission.openQuestions,
          stageEstimates: submission.stageEstimates,
          submittedAt: new Date().toISOString(),
        },
        submission.markdown,
      );
      await fs.writeFile(paths.planMdPath(ctx.projectId, ctx.loopId), doc, 'utf8');
      submitted = true;
      return {
        content: [{ type: 'text' as const, text: 'Plan submitted and recorded. You may end your turn now.' }],
      };
    },
  );

  const server = createSdkMcpServer({ name: SUBMISSIONS_SERVER_NAME, version: '0.1.0', tools: [submitPlan] });
  return { server, wasSubmitted: () => submitted };
}

/**
 * Builds the Agent Design stage's submissions MCP server (`submit_agent_team`).
 * The handler renders each proposed agent into a standard Claude Code subagent
 * `.md` file (frontmatter + system-prompt body) and writes it to the loop's
 * STAGING directory (`loops/<loopId>/agent-team/`) — never directly into the
 * live `code/.claude/agents/` discovery path. Promotion into that live path
 * happens separately, only on human approval (see orchestrator/agentTeamPromotion.ts).
 */
export function buildAgentTeamSubmissionServer(ctx: SubmissionContext): SubmissionServerHandle {
  let submitted = false;
  const submitAgentTeam = tool(
    SUBMIT_AGENT_TEAM_TOOL,
    'Submit the designed subagent team for implementing the approved plan. Call this exactly once. ' +
      'This is the ONLY way to end the Agent Design stage. Each agent becomes a standard Claude Code ' +
      'subagent definition file, so write `description` as the natural-language text Claude itself will ' +
      'use to decide when to delegate to this agent — its quality determines whether the team actually ' +
      'gets used during implementation.',
    {
      orchestrationNotes: z
        .string()
        .default('')
        .describe('Guidance for the Implementation stage on how/when to delegate to each agent.'),
      agents: z
        .array(
          z.object({
            name: z
              .string()
              .regex(/^[a-z][a-z0-9-]*$/, 'lowercase kebab-case, e.g. "code-reviewer"')
              .describe('Unique, kebab-case identifier for this subagent.'),
            description: z
              .string()
              .min(1)
              .describe('Natural-language description of when to delegate to this agent (delegation-matching).'),
            systemPrompt: z.string().min(1).describe("This agent's system prompt / role instructions."),
            tools: z
              .array(z.string())
              .optional()
              .describe('Least-privilege tool allowlist for this role, e.g. a reviewer gets Read/Grep/Glob only.'),
            model: z.string().optional().describe('Model alias, e.g. "sonnet" | "opus" | "haiku" | "inherit".'),
            maxTurns: z.number().int().positive().optional().describe('Runaway-turn cap for this subagent.'),
            permissionMode: z.string().optional(),
            rationale: z
              .string()
              .min(1)
              .describe('Why this role/tool-set was chosen — shown to the human reviewer, never written to disk as part of the agent file.'),
          }),
        )
        .min(1)
        .describe('The proposed subagent team, at least one agent.'),
      openQuestions: z
        .array(
          z.object({
            question: z.string().min(1).describe('The question needing a human answer.'),
            options: z
              .array(z.string().min(1))
              .default([])
              .describe(
                'Zero or more concrete answer choices the reviewer can pick from with one click. Leave empty for a genuinely open-ended question — the reviewer can always type a free-text answer instead.',
              ),
          }),
        )
        .default([])
        .describe(
          'Questions a human reviewer should weigh in on before this team is approved — e.g. an ambiguous ' +
            'scope split between agents, a risky tool grant, or an alternative team shape worth considering.',
        ),
    },
    async (args) => {
      const submission = agentTeamSubmissionSchema.parse(args);
      const dir = paths.agentTeamDir(ctx.projectId, ctx.loopId);
      await fs.mkdir(dir, { recursive: true });

      for (const agent of submission.agents) {
        const md = renderSubagentFile(agent);
        await fs.writeFile(path.join(dir, subagentFileName(agent.name)), md, 'utf8');
      }

      const manifest = agentTeamManifestSchema.parse({
        orchestrationNotes: submission.orchestrationNotes,
        agents: submission.agents.map(({ systemPrompt: _systemPrompt, ...rest }) => rest),
        openQuestions: submission.openQuestions,
      });
      await fs.writeFile(paths.agentTeamManifestPath(ctx.projectId, ctx.loopId), JSON.stringify(manifest, null, 2), 'utf8');

      submitted = true;
      return {
        content: [
          {
            type: 'text' as const,
            text: `Agent team (${submission.agents.length} agent(s)) submitted and staged for review. You may end your turn now.`,
          },
        ],
      };
    },
  );

  const server = createSdkMcpServer({ name: SUBMISSIONS_SERVER_NAME, version: '0.1.0', tools: [submitAgentTeam] });
  return { server, wasSubmitted: () => submitted };
}

/**
 * Builds the Implementation stage's submissions MCP server
 * (`mark_implementation_complete`). Writing `changes.diff` is handled by the
 * stage handler itself (via git, after the run), not by this tool.
 */
export function buildImplementationCompletionServer(ctx: SubmissionContext): SubmissionServerHandle {
  let submitted = false;
  const markComplete = tool(
    MARK_IMPLEMENTATION_COMPLETE_TOOL,
    'Mark the implementation work for this loop complete. Call this exactly once, when you are done. ' +
      'This is the ONLY way to end the Implementation stage.',
    {
      summary: z.string().min(1).describe('What was implemented, in a few sentences.'),
      knownIssues: z.array(z.string()).default([]).describe('Anything left unfinished, risky, or worth flagging.'),
      filesTouched: z.array(z.string()).default([]).describe('Paths of files created or modified, relative to the repo root.'),
      openQuestions: z
        .array(
          z.object({
            question: z.string().min(1).describe('The question needing a human answer.'),
            options: z
              .array(z.string().min(1))
              .default([])
              .describe(
                'Zero or more concrete answer choices the reviewer can pick from with one click. Leave empty for a genuinely open-ended question — the reviewer can always type a free-text answer instead.',
              ),
          }),
        )
        .default([])
        .describe(
          'Questions a human reviewer should weigh in on before this implementation is approved — e.g. gaps in ' +
            'test coverage, an edge case you are unsure about, or a known limitation worth a deliberate call.',
        ),
    },
    async (args) => {
      const submission = implementationCompletionSchema.parse(args);
      await fs.mkdir(paths.implementationDir(ctx.projectId, ctx.loopId), { recursive: true });
      await fs.writeFile(
        paths.implementationCompletionPath(ctx.projectId, ctx.loopId),
        JSON.stringify({ ...submission, submittedAt: new Date().toISOString() }, null, 2),
        'utf8',
      );
      submitted = true;
      return {
        content: [{ type: 'text' as const, text: 'Implementation marked complete. You may end your turn now.' }],
      };
    },
  );

  const server = createSdkMcpServer({ name: SUBMISSIONS_SERVER_NAME, version: '0.1.0', tools: [markComplete] });
  return { server, wasSubmitted: () => submitted };
}

/**
 * Flips each open bug report the Bug Fix run claims to have fixed to
 * `status: 'archived'`, so a fixed bug drops out of the ideation inbox, out of
 * the next loop's Bug Fix work queue, and out of Bug Hunt's do-not-resubmit
 * list without a human having to click Archive on it.
 *
 * This is deliberate user-data mutation, chosen by the loop-0030 reviewer
 * (open question 3: "auto-flip those entries to status:'archived' after a
 * successful submission") over the plan body's original leave-them-alone
 * non-goal. The trade-off is explicit and worth naming: **a model's claim is
 * not evidence**, so this can archive a bug that was not really fixed. What
 * makes that acceptable rather than destructive is that `archived` is
 * reversible straight from the GUI — an archived entry's card offers "Restore
 * to pending" — and nothing is deleted. That is also why the `info` audit line
 * below names every id archived and every id skipped: a model's claim is the
 * only input here.
 *
 * Two postures are load-bearing:
 *
 * - **Guarded.** Only an entry that exists, is `status: 'pending'` and is
 *   `kind: 'bug'` is flipped. Anything else — an unknown or hallucinated id, an
 *   already-consumed entry (this loop's own idea, say), an already-archived
 *   one, or a feature suggestion — is skipped and logged, never created and
 *   never touched. Each id is guarded individually so one bad id cannot skip
 *   the rest.
 * - **Non-fatal, and last.** It runs *after* both of this stage's real
 *   artifacts — `bugfix/report.md` and the knowledge-base append — are on
 *   disk, so it can neither prevent nor condition either write, and every
 *   failure here is swallowed at `warn`. By this point the stage has done its
 *   whole already-paid-for job; a bad write here must not turn a completed Bug
 *   Fix run into a stage failure. The ordering matters in the other direction
 *   too: a throw from one of those writes fails the tool call and leaves the
 *   stage recorded as never having submitted, and a human reruns from there —
 *   so archiving first would hand that rerun a queue with the bugs already
 *   dropped out of it on the strength of a submission that never landed.
 */
async function archiveAddressedBugEntries(ctx: SubmissionContext, addressedBugIds: string[]): Promise<void> {
  try {
    const ids = [...new Set(addressedBugIds.map((id) => id.trim()).filter(Boolean))];
    if (!ids.length) return;

    const archived: string[] = [];
    const skipped: { entryId: string; reason: string }[] = [];

    for (const entryId of ids) {
      try {
        const entry = await getIdeationEntry(ctx.projectId, entryId);
        if (entry.kind !== 'bug') {
          skipped.push({ entryId, reason: `kind is '${entry.kind}', not 'bug'` });
          continue;
        }
        if (entry.status !== 'pending') {
          skipped.push({ entryId, reason: `status is '${entry.status}', not 'pending'` });
          continue;
        }
        await updateIdeationEntry(ctx.projectId, entryId, { status: 'archived' });
        archived.push(entryId);
      } catch (err) {
        if (err instanceof IdeationEntryNotFoundError) {
          skipped.push({ entryId, reason: 'no such ideation entry' });
        } else {
          skipped.push({ entryId, reason: 'update failed' });
          logger.warn(
            { projectId: ctx.projectId, loopId: ctx.loopId, entryId, err },
            'failed to archive addressed bug report after bug-fix submission',
          );
        }
      }
    }

    logger.info(
      { projectId: ctx.projectId, loopId: ctx.loopId, archived, skipped, archivedCount: archived.length },
      `archived ${archived.length} of ${ids.length} addressed bug report(s) after bug-fix submission`,
    );
  } catch (err) {
    // Never fatal: the report is already on disk and the stage's work is done.
    logger.warn(
      { projectId: ctx.projectId, loopId: ctx.loopId, err },
      'auto-archiving addressed bug reports failed; bug-fix submission is unaffected',
    );
  }
}

/**
 * Builds the Bug Fix / Learning stage's submissions MCP server (`submit_learnings`).
 * Writes `bugfix/report.md` and appends each learning to the project-wide
 * `knowledge/knowledge.jsonl`, regenerating the digest — extraction IS this
 * stage's job, so no separate summarization call is needed.
 */
export function buildBugfixSubmissionServer(ctx: SubmissionContext): SubmissionServerHandle {
  let submitted = false;
  const submitLearnings = tool(
    SUBMIT_LEARNINGS_TOOL,
    'Submit a summary of the bug fixes made and any learnings worth remembering for future loops. ' +
      'Call this exactly once, when you are done. This is the ONLY way to end the Bug Fix stage.',
    {
      fixesSummary: z.string().min(1).describe('What was fixed, in a few sentences.'),
      learnings: z
        .array(
          z.object({
            category: z.string().min(1).describe('A short category tag, e.g. "testing", "architecture", "pitfall".'),
            title: z.string().min(1),
            body: z.string().min(1).describe('The learning itself — specific and actionable for a future loop.'),
            tags: z.array(z.string()).default([]),
          }),
        )
        .default([])
        .describe('Structured learnings to persist to the knowledge base for future loops.'),
      addressedBugIds: z
        .array(z.string())
        .default([])
        .describe(
          'Ids of the open bug reports you actually fixed in this run, copied verbatim from the ids ' +
            'in the open-bug-reports list in your prompt (e.g. "idea-0041"). Empty array when you fixed ' +
            'none of them — only list a report whose fix you verified in this run, not one you merely ' +
            'investigated or left in the queue.',
        ),
    },
    async (args) => {
      const submission = bugfixSubmissionSchema.parse(args);
      await fs.mkdir(paths.bugfixDir(ctx.projectId, ctx.loopId), { recursive: true });

      const doc = writeFrontmatterDoc(
        {
          loopId: ctx.loopId,
          submittedAt: new Date().toISOString(),
          learningsCount: submission.learnings.length,
          // Omitted entirely when empty, matching ideationStore.renderEntry's
          // drop-empty-keys convention — an `addressedBugIds: []` line in every
          // report would be noise in the artifact Planning reads back.
          ...(submission.addressedBugIds.length
            ? { addressedBugIds: submission.addressedBugIds }
            : {}),
        },
        submission.addressedBugIds.length
          ? `${submission.fixesSummary.trim()}\n\n**Addressed open bug reports:** ${submission.addressedBugIds.join(', ')}\n`
          : submission.fixesSummary,
      );
      await fs.writeFile(paths.bugfixReportPath(ctx.projectId, ctx.loopId), doc, 'utf8');

      const recorded = await appendKnowledgeEntries(ctx.projectId, ctx.loopId, submission.learnings);
      if (recorded.length) {
        const lines = `${recorded.map((e) => JSON.stringify(e)).join('\n')}\n`;
        await fs.appendFile(paths.bugfixLearningsJsonlPath(ctx.projectId, ctx.loopId), lines, 'utf8');
      }

      // Last, after *both* of this stage's real artifacts are on disk. Every
      // write above can still throw and fail the tool call — which leaves
      // `submitted` false and the stage recorded as never having produced its
      // artifact — and a stage in that state is one a human resumes or reruns.
      // Archiving before them would hand that rerun a work queue with the
      // bugs already removed from it, on the strength of a submission that
      // never completed.
      await archiveAddressedBugEntries(ctx, submission.addressedBugIds);

      submitted = true;
      return {
        content: [
          {
            type: 'text' as const,
            text: `Bug-fix report submitted; ${recorded.length} learning(s) recorded to the knowledge base. You may end your turn now.`,
          },
        ],
      };
    },
  );

  const server = createSdkMcpServer({ name: SUBMISSIONS_SERVER_NAME, version: '0.1.0', tools: [submitLearnings] });
  return { server, wasSubmitted: () => submitted };
}

/**
 * Builds the repo-watcher's `submit_suggestions` server. Unlike the four stage
 * tools, this one is *purely* a structured-capture mechanism: it validates and
 * hands the submission back to its caller rather than writing anything itself.
 * The other four write from the handler because their write IS the stage's
 * completion artifact; this one isn't a pipeline gate at all, so persistence
 * stays with the caller (see watcher/suggestionGenerator.ts).
 */
export function buildSuggestionsServer(onSubmitted: (submission: SuggestionsSubmission) => void) {
  const submitSuggestions = tool(
    SUBMIT_SUGGESTIONS_TOOL,
    'Submit follow-up work suggestions derived from the recent commits. Call this exactly once, ' +
      'even if you have no suggestions (submit an empty list). This is the ONLY way to finish.',
    {
      suggestions: z
        .array(
          z.object({
            title: z.string().min(1).describe('A short, specific title for the suggested next piece of work.'),
            body: z
              .string()
              .min(1)
              .describe('The suggestion as Markdown — what to do and why, concrete enough to plan against.'),
            rationale: z
              .string()
              .min(1)
              .describe('What in the recent changes prompted this — cite the file or commit.'),
          }),
        )
        .default([])
        .describe('Zero or more suggestions. Prefer a few high-value ones over an exhaustive list.'),
    },
    async (args) => {
      const submission = suggestionsSubmissionSchema.parse(args);
      onSubmitted(submission);
      return {
        content: [
          {
            type: 'text' as const,
            text: `${submission.suggestions.length} suggestion(s) recorded to the ideation inbox. You may end your turn now.`,
          },
        ],
      };
    },
  );

  return createSdkMcpServer({ name: SUBMISSIONS_SERVER_NAME, version: '0.1.0', tools: [submitSuggestions] });
}

/**
 * Builds the Bug Hunt generator's `submit_bug_reports` server. Capture-only,
 * for the same reason as `submit_suggestions`: this isn't a pipeline gate, so
 * persistence stays with the caller (see watcher/bugHuntGenerator.ts /
 * watcher/bugHuntStore.ts) rather than happening from inside the tool.
 */
export function buildBugReportsServer(onSubmitted: (submission: BugReportsSubmission) => void) {
  const submitBugReports = tool(
    SUBMIT_BUG_REPORTS_TOOL,
    'Submit the bugs you found in this repository. Call this exactly once, even if you found no bugs ' +
      '(submit an empty list). Describe only the bug and what triggers/reproduces it — do NOT propose a fix ' +
      'or a fix plan; that happens later, only if this bug is promoted into the pipeline. This is the ONLY ' +
      'way to finish.',
    {
      bugs: z
        .array(
          z.object({
            title: z.string().min(1).describe('A short, specific title for the bug.'),
            description: z
              .string()
              .min(1)
              .describe("What the bug is — the incorrect behavior, cited against the specific file(s)/line(s) involved. Do not describe or suggest a fix."),
            trigger: z
              .string()
              .min(1)
              .describe('What triggers or reproduces it — concrete steps, inputs, or conditions.'),
          }),
        )
        .default([])
        .describe('Zero or more bug findings. Prefer a few concrete, verified findings over a long speculative list.'),
    },
    async (args) => {
      const submission = bugReportsSubmissionSchema.parse(args);
      onSubmitted(submission);
      return {
        content: [
          {
            type: 'text' as const,
            text: `${submission.bugs.length} bug(s) recorded to the ideation inbox. You may end your turn now.`,
          },
        ],
      };
    },
  );

  return createSdkMcpServer({ name: SUBMISSIONS_SERVER_NAME, version: '0.1.0', tools: [submitBugReports] });
}

/**
 * Builds the auto-commit's `submit_commit_message` server. Capture-only, for
 * the same reason as `submit_suggestions` above: this isn't a pipeline gate,
 * and the caller (git/workingTreeCommit.ts) owns the commit itself. Keeping
 * the write out of here matters more than usual — the tool runs against a
 * dirty working tree that is about to be published, so it must not be able to
 * touch the repo at all.
 */
export function buildCommitMessageServer(onSubmitted: (submission: CommitMessageSubmission) => void) {
  const submitCommitMessage = tool(
    SUBMIT_COMMIT_MESSAGE_TOOL,
    'Submit the commit message describing the uncommitted changes you were shown. Call this exactly ' +
      'once. This is the ONLY way to finish.',
    {
      subject: z
        .string()
        .min(1)
        .max(120)
        .describe(
          'The first line, in the imperative mood and under ~72 characters — e.g. "add remote push status to the project panel". No trailing period.',
        ),
      body: z
        .string()
        .default('')
        .describe(
          'Optional detail: a short "- " bullet per notable change, explaining what changed and why. Leave empty for a small, self-evident change.',
        ),
    },
    async (args) => {
      const submission = commitMessageSubmissionSchema.parse(args);
      onSubmitted(submission);
      return {
        content: [{ type: 'text' as const, text: 'Commit message recorded. You may end your turn now.' }],
      };
    },
  );

  return createSdkMcpServer({ name: SUBMISSIONS_SERVER_NAME, version: '0.1.0', tools: [submitCommitMessage] });
}

/**
 * Builds the app-update's `submit_release_notes` server. Capture-only, exactly
 * like `submit_suggestions` and `submit_commit_message`: patch notes describe
 * an update, they don't gate one, so nothing is written from here. This tool
 * runs against the repo the server itself is running from, which is the
 * strongest possible reason to keep it incapable of writing anything.
 */
/**
 * The repo-map generator's MCP server. Capture-only: it hands the submission
 * back to the caller, which owns rendering and persistence — the map is not a
 * pipeline gate, so nothing here writes.
 */
export function buildRepoMapServer(onSubmitted: (submission: RepoMapSubmission) => void) {
  const submitRepoMap = tool(
    SUBMIT_REPO_MAP_TOOL,
    'Submit the orientation map for this repository. Call this exactly once. This is the ONLY way to finish.',
    {
      overview: z
        .string()
        .min(1)
        .describe(
          'A few sentences: what this codebase is, how it is laid out, and how its parts fit together. Written for someone who has never opened it.',
        ),
      modules: z
        .array(
          z.object({
            path: z.string().min(1).describe('Repo-relative path to the directory or file.'),
            purpose: z.string().min(1).describe('What lives here and what it is responsible for.'),
          }),
        )
        .default([])
        .describe('The modules that carry the substance. Skip generated output, fixtures, and vendored code.'),
      entryPoints: z
        .array(z.string().min(1))
        .default([])
        .describe('The files someone should read first to understand how execution starts.'),
      conventions: z
        .array(z.string().min(1))
        .default([])
        .describe('Rules a contributor must follow here — testing, naming, structure, error handling.'),
      gotchas: z
        .array(z.string().min(1))
        .default([])
        .describe('Non-obvious traps a newcomer would otherwise hit. Empty if there are none; never invent one.'),
    },
    async (args) => {
      const submission = repoMapSubmissionSchema.parse(args);
      onSubmitted(submission);
      return {
        content: [{ type: 'text' as const, text: 'Repository map recorded. You may end your turn now.' }],
      };
    },
  );

  return createSdkMcpServer({ name: SUBMISSIONS_SERVER_NAME, version: '0.1.0', tools: [submitRepoMap] });
}

export function buildReleaseNotesServer(onSubmitted: (submission: ReleaseNotesSubmission) => void) {
  const submitReleaseNotes = tool(
    SUBMIT_RELEASE_NOTES_TOOL,
    'Submit the patch notes for the commits you were shown. Call this exactly once. This is the ONLY way to finish.',
    {
      summary: z
        .string()
        .min(1)
        .describe(
          'One or two sentences a user of this app would understand, saying what this update changes overall. Describe outcomes, not file names.',
        ),
      highlights: z
        .array(
          z.object({
            title: z.string().min(1).describe('A short label for one notable change.'),
            detail: z.string().min(1).describe('One or two sentences on what it does and why it matters.'),
          }),
        )
        .default([])
        .describe('The handful of changes worth calling out. Merge related commits; skip pure noise.'),
      breaking: z
        .array(z.string().min(1))
        .default([])
        .describe(
          'Anything requiring action from the operator after updating — a new env var, a config change, a manual migration. Empty if there is none; never invent one.',
        ),
    },
    async (args) => {
      const submission = releaseNotesSubmissionSchema.parse(args);
      onSubmitted(submission);
      return {
        content: [{ type: 'text' as const, text: 'Release notes recorded. You may end your turn now.' }],
      };
    },
  );

  return createSdkMcpServer({ name: SUBMISSIONS_SERVER_NAME, version: '0.1.0', tools: [submitReleaseNotes] });
}
