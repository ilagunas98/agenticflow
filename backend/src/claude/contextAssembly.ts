import fs from 'node:fs/promises';
import * as paths from '../projects/paths.js';
import type { Project } from '../projects/schemas.js';
import { agentTeamManifestSchema, reviewDecisionSchema } from '../projects/schemas.js';

async function readIfExists(p: string): Promise<string | undefined> {
  try {
    return await fs.readFile(p, 'utf8');
  } catch {
    return undefined;
  }
}

export interface PlanningContext {
  systemPrompt: string;
  userPrompt: string;
}

/**
 * Assembles the Planning stage's context from files already on disk: the
 * loop's idea, the knowledge digest, the previous loop's bugfix report (if
 * any), and the project's own description/tech stack.
 */
export async function assemblePlanningContext(
  project: Project,
  loopId: string,
  opts: { rejectionNotes?: string } = {},
): Promise<PlanningContext> {
  const ideaMd = await readIfExists(paths.loopIdeaPath(project.id, loopId));
  const knowledgeIndex = await readIfExists(paths.knowledgeIndexPath(project.id));

  const loopNumber = Number.parseInt(loopId.replace('loop-', ''), 10);
  let priorBugfixReport: string | undefined;
  if (loopNumber > 1) {
    const priorLoopId = `loop-${String(loopNumber - 1).padStart(4, '0')}`;
    priorBugfixReport = await readIfExists(
      `${paths.bugfixDir(project.id, priorLoopId)}/report.md`,
    );
  }

  const sections: string[] = [
    'You are the Planning stage of an automated project pipeline. Your job is to read the idea ' +
      'below and produce a clear, actionable implementation plan for it. You have read-only access ' +
      'to the project codebase to understand its current state before planning. When your plan is ' +
      `complete, call the \`submit_plan\` tool exactly once — that is the only way to end this stage. ` +
      'Do not attempt to write or edit any files yourself; planning stages never modify code.',
    `## Project\n\n**${project.name}**\n\n${project.description}${
      project.techStack ? `\n\nTech stack: ${project.techStack}` : ''
    }`,
  ];

  if (knowledgeIndex) {
    sections.push(`## Accumulated knowledge from prior loops\n\n${knowledgeIndex}`);
  }
  if (priorBugfixReport) {
    sections.push(`## Previous loop's bug-fix report\n\n${priorBugfixReport}`);
  }
  if (opts.rejectionNotes) {
    sections.push(
      `## Your previous plan was rejected\n\nA human reviewer rejected your last plan for this loop with ` +
        `this feedback — address it directly in your revised plan:\n\n${opts.rejectionNotes}`,
    );
  }

  const systemPrompt = sections.join('\n\n---\n\n');
  const userPrompt = ideaMd
    ? `Here is the idea to plan for this loop:\n\n${ideaMd}\n\nProduce a plan and submit it via submit_plan.`
    : 'No idea file was found on disk for this loop. Report this via submit_plan risks/openQuestions rather than guessing.';

  return { systemPrompt, userPrompt };
}

export interface AgentDesignContext {
  systemPrompt: string;
  userPrompt: string;
}

/**
 * Assembles the Agent Design stage's context: the approved plan, the knowledge
 * digest, and instructions on the standard subagent frontmatter shape and
 * least-privilege tool philosophy (plan §5).
 */
export async function assembleAgentDesignContext(
  project: Project,
  loopId: string,
  opts: { rejectionNotes?: string } = {},
): Promise<AgentDesignContext> {
  const planMd = await readIfExists(paths.planMdPath(project.id, loopId));
  const knowledgeIndex = await readIfExists(paths.knowledgeIndexPath(project.id));

  const sections: string[] = [
    'You are the Agent Design stage of an automated project pipeline. Your job is to design a team of ' +
      'specialized Claude Code subagents to implement the approved plan below. Each agent you design becomes ' +
      'a real, standard Claude Code subagent definition (the same `.claude/agents/*.md` format a human would ' +
      'hand-author) — the `description` field is what Claude\'s automatic delegation matches against, so write ' +
      'it as a clear, specific natural-language trigger for when that agent should be used. Assign each agent a ' +
      'least-privilege `tools` list for its role (e.g. a reviewer or test-runner role should not get Write/Edit; ' +
      'only agents that need to change code should get Write/Edit/Bash). You have read-only access to the ' +
      'project codebase to inform your design. When your team design is complete, call the `submit_agent_team` ' +
      'tool exactly once — that is the only way to end this stage. Do not write or edit any files yourself.',
    `## Project\n\n**${project.name}**\n\n${project.description}${
      project.techStack ? `\n\nTech stack: ${project.techStack}` : ''
    }`,
  ];

  if (knowledgeIndex) {
    sections.push(`## Accumulated knowledge from prior loops\n\n${knowledgeIndex}`);
  }
  if (opts.rejectionNotes) {
    sections.push(
      `## Your previous agent team design was rejected\n\nA human reviewer rejected your last team design for ` +
        `this loop with this feedback — address it directly in your revised design:\n\n${opts.rejectionNotes}`,
    );
  }

  const systemPrompt = sections.join('\n\n---\n\n');
  const userPrompt = planMd
    ? `Here is the approved plan to design an implementation team for:\n\n${planMd}\n\nDesign a subagent team and submit it via submit_agent_team.`
    : 'No approved plan was found on disk for this loop. Report this via a minimal single-agent team with a clear rationale rather than guessing at a design.';

  return { systemPrompt, userPrompt };
}

export interface ImplementationContext {
  systemPromptAppend: string;
  userPrompt: string;
}

/**
 * Assembles the Implementation stage's context. Unlike the other stages, this
 * one is appended to Claude Code's own default system prompt (`preset: 'claude_code'`)
 * rather than fully replacing it, since this is genuine coding work that benefits
 * from Claude Code's baseline conventions-awareness.
 */
export async function assembleImplementationContext(
  project: Project,
  loopId: string,
  opts: { rejectionNotes?: string } = {},
): Promise<ImplementationContext> {
  const planMd = await readIfExists(paths.planMdPath(project.id, loopId));

  let orchestrationNotes: string | undefined;
  const manifestRaw = await readIfExists(paths.agentTeamManifestPath(project.id, loopId));
  if (manifestRaw) {
    const manifest = agentTeamManifestSchema.parse(JSON.parse(manifestRaw));
    orchestrationNotes = manifest.orchestrationNotes || undefined;
  }

  const sections: string[] = [
    'You are the Implementation stage of an automated project pipeline, running unattended. Implement the ' +
      'approved plan below in this repository. A team of specialized subagents has already been designed and ' +
      'promoted to `.claude/agents/` for this repo — delegate to them via the Agent tool where their described ' +
      'role fits, rather than doing everything in the main thread yourself. When implementation is complete, ' +
      'call the `mark_implementation_complete` tool exactly once — that is the only way to end this stage.',
  ];
  if (orchestrationNotes) {
    sections.push(`## Delegation guidance from Agent Design\n\n${orchestrationNotes}`);
  }
  if (opts.rejectionNotes) {
    sections.push(
      `## Your previous implementation attempt was rejected\n\nA human reviewer rejected your last implementation ` +
        `for this loop with this feedback — address it directly:\n\n${opts.rejectionNotes}`,
    );
  }

  const systemPromptAppend = sections.join('\n\n---\n\n');
  const userPrompt = planMd
    ? `Here is the approved plan to implement:\n\n${planMd}\n\nImplement it, then call mark_implementation_complete.`
    : 'No approved plan was found on disk for this loop. Report this via mark_implementation_complete knownIssues rather than guessing at scope.';

  return { systemPromptAppend, userPrompt };
}

export interface BugfixContext {
  systemPrompt: string;
  userPrompt: string;
}

/**
 * Assembles the Bug Fix / Learning stage's context: the implementation diff,
 * the human reviewer's feedback from IMPLEMENTATION_REVIEW, and the knowledge digest.
 */
export async function assembleBugfixContext(
  project: Project,
  loopId: string,
  opts: { rejectionNotes?: string } = {},
): Promise<BugfixContext> {
  const changesDiff = await readIfExists(paths.implementationChangesDiffPath(project.id, loopId));
  const knowledgeIndex = await readIfExists(paths.knowledgeIndexPath(project.id));

  let reviewNotes: string | undefined;
  const reviewRaw = await readIfExists(paths.implementationReviewPath(project.id, loopId));
  if (reviewRaw) {
    const review = reviewDecisionSchema.parse(JSON.parse(reviewRaw));
    reviewNotes = review.notes;
  }

  const sections: string[] = [
    'You are the Bug Fix / Learning stage of an automated project pipeline. Review the implementation diff ' +
      'below (and any human reviewer feedback), fix any bugs or issues, and then extract learnings worth ' +
      'remembering for future loops of this project. You have full read/write/bash access to the repository. ' +
      'When you are done, call the `submit_learnings` tool exactly once — that is the only way to end this stage.',
    `## Project\n\n**${project.name}**\n\n${project.description}`,
  ];
  if (reviewNotes) {
    sections.push(`## Human reviewer feedback on the implementation\n\n${reviewNotes}`);
  }
  if (changesDiff) {
    sections.push(`## Implementation diff for this loop\n\n\`\`\`diff\n${changesDiff}\n\`\`\``);
  }
  if (knowledgeIndex) {
    sections.push(`## Accumulated knowledge from prior loops\n\n${knowledgeIndex}`);
  }
  if (opts.rejectionNotes) {
    sections.push(
      `## Your previous bug-fix attempt was rejected\n\nA human reviewer rejected your last submission for this ` +
        `loop with this feedback — address it directly:\n\n${opts.rejectionNotes}`,
    );
  }

  const systemPrompt = sections.join('\n\n---\n\n');
  const userPrompt =
    'Review the implementation, fix any bugs you find, and submit your fixes summary and learnings via submit_learnings.';

  return { systemPrompt, userPrompt };
}
