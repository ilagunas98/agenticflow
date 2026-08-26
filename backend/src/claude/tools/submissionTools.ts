import fs from 'node:fs/promises';
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import * as paths from '../../projects/paths.js';
import { planSubmissionSchema } from '../../projects/schemas.js';
import { writeFrontmatterDoc } from '../../utils/markdown.js';

export const SUBMISSIONS_SERVER_NAME = 'submissions';
export const SUBMIT_PLAN_TOOL = 'submit_plan';

/** MCP tool names are namespaced as mcp__<serverName>__<toolName> when Claude calls them. */
export const SUBMIT_PLAN_MCP_NAME = `mcp__${SUBMISSIONS_SERVER_NAME}__${SUBMIT_PLAN_TOOL}`;

export interface SubmissionContext {
  projectId: string;
  loopId: string;
}

/**
 * Builds the submissions MCP server for a single stage invocation. Each
 * stage's `query()` call gets its own instance bound to that call's
 * projectId/loopId via closure, so the handler needs no extra threading.
 */
export function buildSubmissionsServer(ctx: SubmissionContext) {
  const submitPlan = tool(
    SUBMIT_PLAN_TOOL,
    'Submit the finished project plan. Call this exactly once, when the plan is complete. ' +
      'This is the ONLY way to end the Planning stage.',
    {
      markdown: z.string().min(1).describe('The full plan, as Markdown.'),
      summary: z.string().min(1).describe('One or two sentence summary of the plan for a status view.'),
      risks: z.array(z.string()).default([]).describe('Key risks or open concerns with this plan.'),
      openQuestions: z
        .array(z.string())
        .default([])
        .describe('Questions a human reviewer should weigh in on before this plan is approved.'),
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
          submittedAt: new Date().toISOString(),
        },
        submission.markdown,
      );
      await fs.writeFile(paths.planMdPath(ctx.projectId, ctx.loopId), doc, 'utf8');
      return {
        content: [{ type: 'text' as const, text: 'Plan submitted and recorded. You may end your turn now.' }],
      };
    },
  );

  return createSdkMcpServer({
    name: SUBMISSIONS_SERVER_NAME,
    version: '0.1.0',
    tools: [submitPlan],
  });
}
