import { claudeClient, StageSubmissionMissingError, type ClaudeClient } from '../../claude/client.js';
import { assemblePlanningContext } from '../../claude/contextAssembly.js';
import { recordSession } from '../../claude/sessionIndex.js';
import { buildSubmissionsServer, SUBMIT_PLAN_MCP_NAME, SUBMIT_PLAN_TOOL } from '../../claude/tools/submissionTools.js';
import * as paths from '../../projects/paths.js';
import { getProject } from '../../projects/projectStore.js';
import { logger } from '../../utils/logger.js';
import type { StageHandler, StageRunContext, StageRunResult } from '../orchestrator.js';
import { detectRateLimitHint, publishCost, resumeOptions, runSuffix, streamToEventBus } from './stageSupport.js';

const READONLY_TOOLS = ['Read', 'Grep', 'Glob'];

export class PlanningStageHandler implements StageHandler {
  constructor(private readonly client: ClaudeClient = claudeClient) {}

  async run(ctx: StageRunContext): Promise<StageRunResult> {
    const project = await getProject(ctx.projectId);
    const { systemPrompt, userPrompt } = await assemblePlanningContext(project, ctx.loopId, {
      rejectionNotes: ctx.rejectionNotes,
      resumed: Boolean(ctx.resumeSessionId),
    });

    const submissionsServer = buildSubmissionsServer({ projectId: ctx.projectId, loopId: ctx.loopId });
    const cwd = paths.codeDir(ctx.projectId);

    const result = await this.client.run({
      prompt: userPrompt,
      options: {
        cwd,
        systemPrompt,
        tools: READONLY_TOOLS,
        allowedTools: [...READONLY_TOOLS, SUBMIT_PLAN_MCP_NAME],
        disallowedTools: ['Write', 'Edit', 'Bash', 'NotebookEdit'],
        permissionMode: 'dontAsk',
        mcpServers: { submissions: submissionsServer.server },
        // Only project-scoped settings. Omitting this loads the *operator's*
        // ~/.claude settings into every run, which makes a stage's prompt depend
        // on which machine the server happens to run on and silently invalidates
        // the shared cache prefix.
        settingSources: ['project' as const],
        ...(ctx.model ? { model: ctx.model } : {}),
        ...resumeOptions(ctx),
      },
      onMessage: streamToEventBus(ctx),
    });

    await recordSession(ctx.projectId, ctx.loopId, ctx.stage, result.sessionId, cwd);
    if (!submissionsServer.wasSubmitted()) {
      throw new StageSubmissionMissingError(
        SUBMIT_PLAN_TOOL,
        result.sessionId,
        result.costUsd,
        result.tokens,
        detectRateLimitHint(result.messages),
      );
    }
    publishCost(ctx, result);
    logger.info(
      { projectId: ctx.projectId, loopId: ctx.loopId, costUsd: result.costUsd },
      'planning stage finished',
    );

    return {
      summary: `Plan submitted ${runSuffix(result, Boolean(ctx.resumeSessionId))}`,
      costUsd: result.costUsd,
      tokens: result.tokens,
    };
  }
}
