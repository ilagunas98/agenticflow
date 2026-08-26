import fs from 'node:fs/promises';
import * as paths from '../projects/paths.js';
import type { Project } from '../projects/schemas.js';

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
