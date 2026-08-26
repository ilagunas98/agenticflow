import { config } from '../../config.js';
import { claudeClient, type ClaudeClient } from '../../claude/client.js';
import { assembleAgentDesignContext } from '../../claude/contextAssembly.js';
import { recordSession } from '../../claude/sessionIndex.js';
import {
  buildAgentTeamSubmissionServer,
  SUBMIT_AGENT_TEAM_MCP_NAME,
} from '../../claude/tools/submissionTools.js';
import * as paths from '../../projects/paths.js';
import { getProject } from '../../projects/projectStore.js';
import { logger } from '../../utils/logger.js';
import type { StageHandler, StageRunContext, StageRunResult } from '../orchestrator.js';
import { publishCost, resumeOptions, runSuffix, streamToEventBus } from './stageSupport.js';

const READONLY_TOOLS = ['Read', 'Grep', 'Glob'];

export class AgentDesignStageHandler implements StageHandler {
  constructor(private readonly client: ClaudeClient = claudeClient) {}

  async run(ctx: StageRunContext): Promise<StageRunResult> {
    const project = await getProject(ctx.projectId);
    const { systemPrompt, userPrompt } = await assembleAgentDesignContext(project, ctx.loopId, {
      rejectionNotes: ctx.rejectionNotes,
    });

    const submissionsServer = buildAgentTeamSubmissionServer({ projectId: ctx.projectId, loopId: ctx.loopId });
    const cwd = paths.codeDir(ctx.projectId);

    const result = await this.client.run({
      prompt: userPrompt,
      options: {
        cwd,
        systemPrompt,
        tools: READONLY_TOOLS,
        allowedTools: [...READONLY_TOOLS, SUBMIT_AGENT_TEAM_MCP_NAME],
        disallowedTools: ['Write', 'Edit', 'Bash', 'NotebookEdit'],
        permissionMode: 'dontAsk',
        maxTurns: config.stageBudgets.AGENT_DESIGN.maxTurns,
        mcpServers: { submissions: submissionsServer },
        ...resumeOptions(ctx),
      },
      onMessage: streamToEventBus(ctx),
    });

    await recordSession(ctx.projectId, ctx.loopId, ctx.stage, result.sessionId, cwd);
    publishCost(ctx, result);
    logger.info(
      { projectId: ctx.projectId, loopId: ctx.loopId, costUsd: result.costUsd },
      'agent design stage finished',
    );

    return {
      summary: `Agent team submitted ${runSuffix(result, Boolean(ctx.resumeSessionId))}`,
      costUsd: result.costUsd,
    };
  }
}
