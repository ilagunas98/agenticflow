import { claudeClient, StageSubmissionMissingError, type ClaudeClient } from '../../claude/client.js';
import { assembleBugfixContext } from '../../claude/contextAssembly.js';
import { recordSession } from '../../claude/sessionIndex.js';
import {
  buildBugfixSubmissionServer,
  SUBMIT_LEARNINGS_MCP_NAME,
  SUBMIT_LEARNINGS_TOOL,
} from '../../claude/tools/submissionTools.js';
import * as paths from '../../projects/paths.js';
import { getProject } from '../../projects/projectStore.js';
import { logger } from '../../utils/logger.js';
import type { StageHandler, StageRunContext, StageRunResult } from '../orchestrator.js';
import {
  detectRateLimitHint,
  publishCost,
  resumeOptions,
  runSuffix,
  streamToEventBus,
  writeConfinementOptions,
} from './stageSupport.js';

const BUGFIX_TOOLS = ['Read', 'Write', 'Edit', 'Bash', 'Grep', 'Glob'];

export class BugfixStageHandler implements StageHandler {
  constructor(private readonly client: ClaudeClient = claudeClient) {}

  async run(ctx: StageRunContext): Promise<StageRunResult> {
    const project = await getProject(ctx.projectId);
    // No rejection notes: BUGFIX is followed by IDEATION, not a review gate, so
    // it can never be rejected and redone.
    const { systemPrompt, userPrompt } = await assembleBugfixContext(project, ctx.loopId);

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
        mcpServers: { submissions: submissionsServer.server },
        // Only project-scoped settings. Omitting this loads the *operator's*
        // ~/.claude settings into every run, which makes a stage's prompt depend
        // on which machine the server happens to run on and silently invalidates
        // the shared cache prefix.
        settingSources: ['project' as const],
        ...writeConfinementOptions(ctx, cwd),
        ...(ctx.model ? { model: ctx.model } : {}),
        ...resumeOptions(ctx),
      },
      onMessage: streamToEventBus(ctx),
    });

    await recordSession(ctx.projectId, ctx.loopId, ctx.stage, result.sessionId, cwd);
    if (!submissionsServer.wasSubmitted()) {
      throw new StageSubmissionMissingError(
        SUBMIT_LEARNINGS_TOOL,
        result.sessionId,
        result.costUsd,
        result.tokens,
        detectRateLimitHint(result.messages),
      );
    }
    publishCost(ctx, result);
    logger.info(
      { projectId: ctx.projectId, loopId: ctx.loopId, costUsd: result.costUsd },
      'bugfix stage finished',
    );

    return {
      summary: `Bug fixes and learnings submitted ${runSuffix(result, Boolean(ctx.resumeSessionId))}`,
      costUsd: result.costUsd,
      tokens: result.tokens,
    };
  }
}
