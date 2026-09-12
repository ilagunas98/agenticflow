import fs from 'node:fs/promises';
import { SYSTEM_PROMPT_DYNAMIC_BOUNDARY } from '@anthropic-ai/claude-agent-sdk';
import { ensureRepoMap } from '../knowledge/repoMap.js';
import { readLoopIdeaSnapshot } from '../orchestrator/loopLifecycle.js';
import { listOpenBugEntries } from '../projects/ideationStore.js';
import * as paths from '../projects/paths.js';
import type { Project } from '../projects/schemas.js';
import {
  agentTeamManifestSchema,
  implementationCompletionSchema,
  reviewDecisionSchema,
} from '../projects/schemas.js';
import {
  MAX_INLINE_DIFF_CHARS,
  MAX_INLINE_PLAN_CHARS,
  truncateForPrompt,
} from './promptBudget.js';
import {
  joinSections,
  knowledgeSection,
  openBugReportsSection,
  projectSection,
  rejectionSection,
  tokenHistorySection,
} from './promptSections.js';
import { readSpendLedger, summarizeStageSpendHistory } from './spendLedger.js';
import { logger } from '../utils/logger.js';

async function readIfExists(p: string): Promise<string | undefined> {
  try {
    return await fs.readFile(p, 'utf8');
  } catch {
    return undefined;
  }
}

/**
 * Every stage's system prompt is built as `[static, BOUNDARY, ...dynamic]`.
 *
 * Blocks before the marker are eligible for cross-session prompt caching, so
 * "static" here means byte-identical across every loop *and every project on
 * this server* — the role paragraph, the tool contract, the repo-map usage rule.
 * A project name, loop id, sha, or digest placed before the boundary silently
 * poisons the shared prefix for everyone, so the split is enforced by keeping
 * all the volatile builders in `promptSections.ts` and only ever passing their
 * output to `dynamic`.
 *
 * Worth knowing: caching has a model-dependent *minimum* cacheable prefix (512
 * tokens on Opus 5, more on smaller models). These static blocks may sit under
 * it, in which case the marker is inert rather than wrong — the token
 * instrumentation on the spend ledger is what tells you which.
 */
function withCacheBoundary(staticPrefix: string, ...dynamic: Array<string | undefined | false>): string[] {
  const tail = joinSections(...dynamic);
  return tail ? [staticPrefix, SYSTEM_PROMPT_DYNAMIC_BOUNDARY, tail] : [staticPrefix];
}

/**
 * Told to every stage, in place of the old "you have read-only access to the
 * codebase to understand its current state". Without this instruction the map is
 * pure added cost: the model reads it *and* sweeps the tree anyway.
 */
const REPO_MAP_INSTRUCTION =
  'A map of this codebase is included below. Start from it. It is a summary, not the source of truth — ' +
  'use Read/Grep/Glob only to verify a specific claim it makes or to fill a gap it leaves, naming the file ' +
  'you need rather than re-surveying the tree. Do not enumerate the repository from scratch.';

/**
 * Told to the two stages that end by calling a submission tool and may delegate
 * (Implementation and Bug Fix). Both run as a *single* non-interactive
 * `query()`: nothing sends a follow-up turn, so ending a turn to wait on
 * something is the same as ending the run.
 *
 * loop-0005's Implementation stage did exactly that, twice. It launched Part A
 * and Part B via the Agent tool, said "I'll wait for the notifications from
 * both agents before proceeding to Part C", and ended its turn. Both runs
 * ended there, their subagents killed mid-exploration before either had
 * written a byte, `mark_implementation_complete` never called — $0.97 and then
 * $0.6 for two 0-byte diffs.
 *
 * The decisive detail is that **the model never asked for background
 * execution**: both calls passed only `description`/`subagent_type`/`prompt`.
 * `AgentInput.run_in_background` defaults to *true* ("Agents run in the
 * background by default; you will be notified when one completes"), and the
 * tool's own description argues for leaving it that way "so the user can hand
 * you other work". In a stage run there is no user, no next turn, and no way
 * for that notification to ever be delivered. So the instruction has to name
 * the parameter — telling a model not to "launch background agents" while the
 * tool backgrounds them by default and advises doing so is not an instruction
 * it can act on.
 */
const SINGLE_TURN_INSTRUCTION =
  'You get exactly one turn, and nothing will wake you up: this stage is a single non-interactive run with ' +
  'no human, no follow-up message, and no way to receive a notification. **Every Agent call you make must ' +
  'pass `run_in_background: false`.** That parameter defaults to true, and the Agent tool will otherwise ' +
  'return an agentId immediately and run the subagent in the background — where its result can never reach ' +
  'you, because this run ends the moment you end your turn. Pass it on every call, and use the result the ' +
  'tool returns before moving on. Never end your turn to wait for a notification, a poll, a background ' +
  'agent or another process: the run ends with your turn, any work still in flight is killed, and the stage ' +
  'is recorded as failed however much it cost. If you cannot finish everything, do what you can and report ' +
  'the rest as known issues in your submission tool call, which is the only thing that ends this stage ' +
  'successfully.';

function repoMapSection(map: string | undefined): string | undefined {
  if (!map) return undefined;
  return `## Repository map\n\n${map}`;
}

/**
 * A stage retried after a rejection resumes its recorded SDK session, so the
 * artifact it produced and the context it gathered are already in the
 * conversation. Re-sending them would pay full price for something the model is
 * already holding, so a resumed run gets the reviewer's feedback as a new turn
 * and nothing else.
 */
function revisionTurn(artifact: string, notes: string | undefined, submitTool: string): string {
  const feedback = notes
    ? `A human reviewer rejected the ${artifact} you just produced, with this feedback:\n\n${notes}`
    : `A human reviewer rejected the ${artifact} you just produced.`;
  return `${feedback}\n\nRevise it to address the feedback directly, then call ${submitTool} again. You already have the full context from earlier in this session — do not re-read the repository from scratch.`;
}

export interface StageContextOptions {
  rejectionNotes?: string;
  /** True when this run continues the rejected run's SDK session. */
  resumed?: boolean;
}

// --- Planning ---------------------------------------------------------------

export interface PlanningContext {
  systemPrompt: string[];
  userPrompt: string;
}

const PLANNING_STATIC =
  'You are the Planning stage of AgenticFlow, an automated project pipeline. Your job is to read the idea you are given ' +
  'and produce a clear, actionable implementation plan for it. When your plan is complete, call the ' +
  '`submit_plan` tool exactly once — that is the only way to end this stage. Do not attempt to write or edit ' +
  'any files yourself; planning stages never modify code.\n\n' +
  REPO_MAP_INSTRUCTION +
  '\n\nAlso use `submit_plan`\'s `stageEstimates` field to estimate remaining-stage token usage for the ' +
  'stages still ahead in this loop, using any historical calibration data you are given as a guide.' +
  '\n\nFor each open question, fill `options` with a short list of concrete choices when the answer space is ' +
  'reasonably enumerable (e.g. a choice of library, a yes/no policy decision, a naming convention), and leave ' +
  'it empty when the question is genuinely open-ended (e.g. "what should the rate limit be?").';

/**
 * Assembles the Planning stage's context from files already on disk: the
 * loop's idea, the repo map, the knowledge digest, the previous loop's bugfix
 * report (if any), and the project's own description/tech stack.
 */
export async function assemblePlanningContext(
  project: Project,
  loopId: string,
  opts: StageContextOptions = {},
): Promise<PlanningContext> {
  const [ideaMd, knowledgeIndex, repoMap, spendLedger, ideaSnapshot] = await Promise.all([
    readIfExists(paths.loopIdeaPath(project.id, loopId)),
    readIfExists(paths.knowledgeIndexPath(project.id)),
    ensureRepoMap(project.id),
    readSpendLedger(project.id),
    readLoopIdeaSnapshot(project.id, loopId),
  ]);

  const loopNumber = Number.parseInt(loopId.replace('loop-', ''), 10);
  let priorBugfixReport: string | undefined;
  if (loopNumber > 1) {
    const priorLoopId = `loop-${String(loopNumber - 1).padStart(4, '0')}`;
    priorBugfixReport = await readIfExists(paths.bugfixReportPath(project.id, priorLoopId));
  }

  const systemPrompt = withCacheBoundary(
    PLANNING_STATIC,
    projectSection(project),
    repoMapSection(repoMap),
    knowledgeSection(knowledgeIndex),
    priorBugfixReport && `## Previous loop's bug-fix report\n\n${priorBugfixReport}`,
    // Project-specific calibration data, so it belongs in the dynamic half —
    // never before the cache boundary.
    tokenHistorySection(summarizeStageSpendHistory(spendLedger)),
    // This loop's idea `kind` lives in per-loop idea.md frontmatter, never in
    // anything before the cache boundary — a bug-vs-feature hint here is
    // exactly the kind of loop-specific fact that would poison the shared
    // static prefix if it leaked upstream of it.
    ideaSnapshot?.kind === 'bug' &&
      "This loop's idea is a bug report — the goal of Planning is to diagnose the cause and produce a fix " +
        'plan, not design a new feature.',
    // On a resumed retry the notes lead the new turn instead, so they are not
    // also pinned into the system prompt.
    !opts.resumed && rejectionSection('plan', opts.rejectionNotes),
  );

  if (opts.resumed) {
    return { systemPrompt, userPrompt: revisionTurn('plan', opts.rejectionNotes, 'submit_plan') };
  }

  const userPrompt = ideaMd
    ? `Here is the idea to plan for this loop:\n\n${ideaMd}\n\nProduce a plan and submit it via submit_plan.`
    : 'No idea file was found on disk for this loop. Report this via submit_plan risks/openQuestions rather than guessing.';

  return { systemPrompt, userPrompt };
}

// --- Agent Design -----------------------------------------------------------

export interface AgentDesignContext {
  systemPrompt: string[];
  userPrompt: string;
}

const AGENT_DESIGN_STATIC =
  'You are the Agent Design stage of AgenticFlow, an automated project pipeline. Your job is to design a team of ' +
  'specialized Claude Code subagents to implement the approved plan you are given. Each agent you design ' +
  'becomes a real, standard Claude Code subagent definition (the same `.claude/agents/*.md` format a human ' +
  "would hand-author) — the `description` field is what Claude's automatic delegation matches against, so " +
  'write it as a clear, specific natural-language trigger for when that agent should be used. Assign each ' +
  'agent a least-privilege `tools` list for its role (e.g. a reviewer or test-runner role should not get ' +
  'Write/Edit; only agents that need to change code should get Write/Edit/Bash). When your team design is ' +
  'complete, call the `submit_agent_team` tool exactly once — that is the only way to end this stage. Do not ' +
  'write or edit any files yourself.\n\n' +
  REPO_MAP_INSTRUCTION +
  '\n\nAlso use `submit_agent_team`\'s `openQuestions` field to surface anything about the proposed team a ' +
  'human should weigh in on before approving it — an ambiguous scope split between agents, a risky tool ' +
  'grant, or an alternative team shape worth considering. For each open question, fill `options` with a ' +
  'short list of concrete choices when the answer space is reasonably enumerable, and leave it empty when ' +
  'the question is genuinely open-ended.';

/**
 * Assembles the Agent Design stage's context: the approved plan, the repo map,
 * the knowledge digest, and instructions on the standard subagent frontmatter
 * shape and least-privilege tool philosophy (plan §5).
 */
export async function assembleAgentDesignContext(
  project: Project,
  loopId: string,
  opts: StageContextOptions = {},
): Promise<AgentDesignContext> {
  const [planMd, knowledgeIndex, repoMap] = await Promise.all([
    readIfExists(paths.planMdPath(project.id, loopId)),
    readIfExists(paths.knowledgeIndexPath(project.id)),
    ensureRepoMap(project.id),
  ]);

  const systemPrompt = withCacheBoundary(
    AGENT_DESIGN_STATIC,
    projectSection(project),
    repoMapSection(repoMap),
    knowledgeSection(knowledgeIndex),
    !opts.resumed && rejectionSection('agent team design', opts.rejectionNotes),
  );

  if (opts.resumed) {
    return {
      systemPrompt,
      userPrompt: revisionTurn('agent team design', opts.rejectionNotes, 'submit_agent_team'),
    };
  }

  const userPrompt = planMd
    ? `Here is the approved plan to design an implementation team for:\n\n${truncateForPrompt(planMd, MAX_INLINE_PLAN_CHARS, 'plan')}\n\nDesign a subagent team and submit it via submit_agent_team.`
    : 'No approved plan was found on disk for this loop. Report this via a minimal single-agent team with a clear rationale rather than guessing at a design.';

  return { systemPrompt, userPrompt };
}

// --- Implementation ---------------------------------------------------------

export interface ImplementationContext {
  systemPromptAppend: string;
  userPrompt: string;
}

/**
 * Assembles the Implementation stage's context. Unlike the other stages, this
 * one is appended to Claude Code's own default system prompt (`preset:
 * 'claude_code'`) rather than fully replacing it, since this is genuine coding
 * work that benefits from Claude Code's baseline conventions-awareness. The
 * preset is the cacheable prefix here, which is why it also sets
 * `excludeDynamicSections` — see implementation.ts.
 */
export async function assembleImplementationContext(
  project: Project,
  loopId: string,
  opts: StageContextOptions = {},
): Promise<ImplementationContext> {
  const [planMd, manifestRaw, knowledgeIndex, repoMap] = await Promise.all([
    readIfExists(paths.planMdPath(project.id, loopId)),
    readIfExists(paths.agentTeamManifestPath(project.id, loopId)),
    readIfExists(paths.knowledgeIndexPath(project.id)),
    ensureRepoMap(project.id),
  ]);

  let orchestrationNotes: string | undefined;
  if (manifestRaw) {
    const manifest = agentTeamManifestSchema.parse(JSON.parse(manifestRaw));
    orchestrationNotes = manifest.orchestrationNotes || undefined;
  }

  const systemPromptAppend = joinSections(
    'You are the Implementation stage of AgenticFlow, an automated project pipeline, running unattended. Implement the ' +
      'approved plan you are given in this repository. A team of specialized subagents has already been ' +
      'designed and promoted to `.claude/agents/` for this repo — delegate to them via the Agent tool where ' +
      'their described role fits, rather than doing everything in the main thread yourself. When ' +
      'implementation is complete, call the `mark_implementation_complete` tool exactly once — that is the ' +
      'only way to end this stage.\n\n' +
      SINGLE_TURN_INSTRUCTION +
      '\n\n' +
      REPO_MAP_INSTRUCTION +
      '\n\nAlso use `mark_implementation_complete`\'s `openQuestions` field to surface anything a human should ' +
      'weigh in on before approving this implementation — a gap in test coverage, an edge case you are unsure ' +
      'about, or a known limitation worth a deliberate call. For each open question, fill `options` with a ' +
      'short list of concrete choices when the answer space is reasonably enumerable, and leave it empty when ' +
      'the question is genuinely open-ended.',
    projectSection(project),
    repoMapSection(repoMap),
    knowledgeSection(knowledgeIndex),
    orchestrationNotes && `## Delegation guidance from Agent Design\n\n${orchestrationNotes}`,
    rejectionSection('implementation', opts.rejectionNotes),
  );

  const userPrompt = planMd
    ? `Here is the approved plan to implement:\n\n${truncateForPrompt(planMd, MAX_INLINE_PLAN_CHARS, 'plan')}\n\nImplement it, then call mark_implementation_complete.`
    : 'No approved plan was found on disk for this loop. Report this via mark_implementation_complete knownIssues rather than guessing at scope.';

  return { systemPromptAppend, userPrompt };
}

// --- Bug Fix / Learning -----------------------------------------------------

export interface BugfixContext {
  systemPrompt: string[];
  userPrompt: string;
}

const BUGFIX_STATIC =
  'You are the Bug Fix / Learning stage of AgenticFlow, an automated project pipeline. Review the implementation you are ' +
  'given (and any human reviewer feedback), fix any bugs or issues, and then extract learnings worth ' +
  'remembering for future loops of this project. You have full read/write/bash access to the repository. ' +
  'When you are done, call the `submit_learnings` tool exactly once — that is the only way to end this ' +
  'stage.\n\n' +
  SINGLE_TURN_INSTRUCTION +
  '\n\n' +
  REPO_MAP_INSTRUCTION;

/**
 * The Bug Fix stage's closing instruction.
 *
 * The open bug reports are a **work queue**, not background reading: this stage
 * is the only one that fixes bugs, so a list it was told to merely "consider"
 * is a list nothing ever acts on. Three framings in here are load-bearing:
 * bugs touching this loop's change come first (they are the ones this loop is
 * accountable for and the ones whose context is freshest), every fix has to be
 * verified because this stage has **no review gate** and its output is published
 * when the loop closes, and anything too large to finish safely is left in the
 * queue and named — an unreported half-fix is worse than an untouched bug.
 *
 * Worded so it still reads correctly when there are no open bug reports at all
 * and `openBugReportsSection` therefore contributed nothing.
 */
const BUGFIX_CLOSING_INSTRUCTION =
  'Review the implementation and fix any bugs you find in it. Any open bug reports listed above are this ' +
  "project's work queue: work through as many of them as you can, starting with any caused by or " +
  'overlapping this loop\'s change, then the rest. Prefer small, local, verified fixes over large ' +
  'rewrites, and leave anything you judge too large to finish safely in this stage in the queue, saying so ' +
  'in `fixesSummary`. This stage has no review gate and its output is published when the loop closes, so ' +
  'verify each fix rather than assuming it. List the ids of the bug reports you actually fixed in ' +
  '`addressedBugIds`, then submit your fixes summary and learnings via `submit_learnings`.';

/**
 * Assembles the Bug Fix / Learning stage's context.
 *
 * The stable half (role, project, repo map, knowledge) stays in the system
 * prompt; everything about *this loop's* change — what Implementation reported,
 * the diffstat, the diff, the reviewer's notes — goes in the user prompt. That
 * ordering is deliberate on both counts: volatile content belongs after the last
 * cache breakpoint, and the diff was previously inlined untruncated into the
 * system prompt, which is the single largest prompt in the pipeline.
 */
export async function assembleBugfixContext(
  project: Project,
  loopId: string,
): Promise<BugfixContext> {
  const [changesDiff, changesStat, completionRaw, knowledgeIndex, repoMap, reviewRaw, openBugs] =
    await Promise.all([
      readIfExists(paths.implementationChangesDiffPath(project.id, loopId)),
      readIfExists(paths.implementationChangesStatPath(project.id, loopId)),
      readIfExists(paths.implementationCompletionPath(project.id, loopId)),
      readIfExists(paths.knowledgeIndexPath(project.id)),
      ensureRepoMap(project.id),
      readIfExists(paths.implementationReviewPath(project.id, loopId)),
      // The work queue is a *supplement* to this stage's job, never a
      // precondition for it: an unreadable or malformed ideation entry must
      // never fail a paid stage, so this degrades to "no open bugs".
      listOpenBugEntries(project.id).catch((err: unknown) => {
        logger.warn(
          { projectId: project.id, err },
          'failed to read open bug reports for Bug Fix prompt (non-fatal)',
        );
        return [];
      }),
    ]);

  let reviewNotes: string | undefined;
  if (reviewRaw) {
    reviewNotes = reviewDecisionSchema.parse(JSON.parse(reviewRaw)).notes;
  }

  // Implementation already wrote a structured account of what it did. Reading it
  // back is far cheaper than making this stage re-derive intent from raw diff
  // text — but it is best-effort: a stage that failed after writing the diff
  // leaves no completion.json, and the diff alone must still work.
  let completionSection: string | undefined;
  if (completionRaw) {
    try {
      const completion = implementationCompletionSchema.parse(JSON.parse(completionRaw));
      const parts = [`**Summary:** ${completion.summary}`];
      if (completion.knownIssues.length) {
        parts.push(`**Known issues it flagged:**\n${completion.knownIssues.map((i) => `- ${i}`).join('\n')}`);
      }
      if (completion.filesTouched.length) {
        parts.push(`**Files it reports touching:**\n${completion.filesTouched.map((f) => `- \`${f}\``).join('\n')}`);
      }
      if (completion.agentInvocationsSummary && completion.agentInvocationsSummary.count > 0) {
        parts.push(
          `**Agent delegations:** ${completion.agentInvocationsSummary.count} invocation(s) — ` +
            completion.agentInvocationsSummary.subagents.join(', '),
        );
      }
      completionSection = `## What the Implementation stage reported\n\n${parts.join('\n\n')}`;
    } catch {
      completionSection = undefined;
    }
  }

  const systemPrompt = withCacheBoundary(
    BUGFIX_STATIC,
    projectSection(project),
    repoMapSection(repoMap),
    knowledgeSection(knowledgeIndex),
  );

  const userPrompt = joinSections(
    completionSection,
    // Uncapped on purpose: the stat is small and is the one thing guaranteed to
    // describe the *whole* change even when the diff body below is truncated.
    changesStat && `## Files changed\n\n\`\`\`\n${changesStat.trim()}\n\`\`\``,
    changesDiff &&
      `## Implementation diff for this loop\n\n\`\`\`diff\n${truncateForPrompt(changesDiff, MAX_INLINE_DIFF_CHARS, 'diff')}\n\`\`\``,
    reviewNotes && `## Human reviewer feedback on the implementation\n\n${reviewNotes}`,
    // Volatile, per-project, and therefore user-prompt only: putting this in the
    // system prompt's pre-boundary half would poison the server-wide shared
    // cache prefix.
    openBugReportsSection(openBugs),
    BUGFIX_CLOSING_INSTRUCTION,
  );

  return { systemPrompt, userPrompt };
}
