import { config } from '../../config.js';
import { claudeClient, type ClaudeClient } from '../../claude/client.js';
import { assembleBugfixContext } from '../../claude/contextAssembly.js';
import { recordSession } from '../../claude/sessionIndex.js';
import { buildBugfixSubmissionServer, SUBMIT_LEARNINGS_MCP_NAME } from '../../claude/tools/submissionTools.js';
import * as paths from '../../projects/paths.js';
import { getProject } from '../../projects/projectStore.js';
import { eventBus } from '../../events/bus.js';
import { logger } from '../../utils/logger.js';
import type { StageHandler, StageRunContext } from '../orchestrator.js';

const BUGFIX_TOOLS = ['Read', 'Write', 'Edit', 'Bash', 'Grep', 'Glob'];

export class BugfixStageHandler implements StageHandler {
  constructor(private readonly client: ClaudeClient = claudeClient) {}

  async run(ctx: StageRunContext): Promise<{ summary: string }> {
    const project = await getProject(ctx.projectId);
    const { systemPrompt, userPrompt } = await assembleBugfixContext(project, ctx.loopId, {
      rejectionNotes: ctx.rejectionNotes,
    });

    const submissionsServer = buildBugfixSubmissionServer({ projectId: ctx.projectId, loopId: ctx.loopId });
    const cwd = paths.codeDir(ctx.projectId);

    const result = await this.client.run({
      prompt: userPrompt,
      options: {
        cwd,
        systemPrompt,
        tools: BUGFIX_TOOLS,
        allowedTools: [...BUGFIX_TOOLS, SUBMIT_LEARNINGS_MCP_NAME],
        // Full autonomy per the user's explicit decision — no per-tool allowlist gating.
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        maxTurns: config.stageBudgets.BUGFIX.maxTurns,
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
      'bugfix stage finished',
    );

    return { summary: `Bug fixes and learnings submitted after ${result.numTurns} turn(s), $${result.costUsd.toFixed(4)}.` };
  }
}
