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
import { eventBus } from '../../events/bus.js';
import { logger } from '../../utils/logger.js';
import type { StageHandler, StageRunContext } from '../orchestrator.js';

const READONLY_TOOLS = ['Read', 'Grep', 'Glob'];

export class AgentDesignStageHandler implements StageHandler {
  constructor(private readonly client: ClaudeClient = claudeClient) {}

  async run(ctx: StageRunContext): Promise<{ summary: string }> {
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
      },
      onMessage: (message) => {
        if (message.type === 'assistant') {
          for (const block of message.message.content) {
            if (block.type === 'text') {
              eventBus.publish({
                type: 'text',
                projectId: ctx.projectId,
                loopId: ctx.loopId,
                stage: ctx.stage,
                data: { text: block.text },
              });
            } else if (block.type === 'tool_use') {
              eventBus.publish({
                type: 'tool_use',
                projectId: ctx.projectId,
                loopId: ctx.loopId,
                stage: ctx.stage,
                data: { name: block.name, input: block.input },
              });
            }
          }
        }
      },
    });

    await recordSession(ctx.projectId, ctx.loopId, ctx.stage, result.sessionId, cwd);
    eventBus.publish({
      type: 'cost',
      projectId: ctx.projectId,
      loopId: ctx.loopId,
      stage: ctx.stage,
      data: { costUsd: result.costUsd, numTurns: result.numTurns },
    });
    logger.info(
      { projectId: ctx.projectId, loopId: ctx.loopId, costUsd: result.costUsd },
      'agent design stage finished',
    );

    return { summary: `Agent team submitted after ${result.numTurns} turn(s), $${result.costUsd.toFixed(4)}.` };
  }
}
