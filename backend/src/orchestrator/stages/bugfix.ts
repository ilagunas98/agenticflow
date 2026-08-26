import { config } from '../../config.js';
import { claudeClient, type ClaudeClient } from '../../claude/client.js';
import { assembleBugfixContext } from '../../claude/contextAssembly.js';
import { recordSession } from '../../claude/sessionIndex.js';
import { buildBugfixSubmissionServer, SUBMIT_LEARNINGS_MCP_NAME } from '../../claude/tools/submissionTools.js';
import * as paths from '../../projects/paths.js';
import { getProject } from '../../projects/projectStore.js';
import { logger } from '../../utils/logger.js';
import type { StageHandler, StageRunContext, StageRunResult } from '../orchestrator.js';
import { publishCost, resumeOptions, runSuffix, streamToEventBus } from './stageSupport.js';

const BUGFIX_TOOLS = ['Read', 'Write', 'Edit', 'Bash', 'Grep', 'Glob'];

export class BugfixStageHandler implements StageHandler {
  constructor(private readonly client: ClaudeClient = claudeClient) {}

  async run(ctx: StageRunContext): Promise<StageRunResult> {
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
        ...resumeOptions(ctx),
      },
      onMessage: streamToEventBus(ctx),
    });

    await recordSession(ctx.projectId, ctx.loopId, ctx.stage, result.sessionId, cwd);
    publishCost(ctx, result);
    logger.info(
      { projectId: ctx.projectId, loopId: ctx.loopId, costUsd: result.costUsd },
      'bugfix stage finished',
    );

    return {
      summary: `Bug fixes and learnings submitted ${runSuffix(result, Boolean(ctx.resumeSessionId))}`,
      costUsd: result.costUsd,
    };
  }
}
