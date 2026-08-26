import fs from 'node:fs/promises';
import { config } from '../../config.js';
import { claudeClient, type ClaudeClient } from '../../claude/client.js';
import { assembleImplementationContext } from '../../claude/contextAssembly.js';
import { recordSession } from '../../claude/sessionIndex.js';
import {
  buildImplementationCompletionServer,
  MARK_IMPLEMENTATION_COMPLETE_MCP_NAME,
} from '../../claude/tools/submissionTools.js';
import { currentSha, diffSince } from '../../git/gitClient.js';
import * as paths from '../../projects/paths.js';
import { getProject } from '../../projects/projectStore.js';
import { eventBus } from '../../events/bus.js';
import { logger } from '../../utils/logger.js';
import type { StageHandler, StageRunContext } from '../orchestrator.js';

const IMPLEMENTATION_TOOLS = ['Read', 'Write', 'Edit', 'Bash', 'Grep', 'Glob', 'Agent'];

export class ImplementationStageHandler implements StageHandler {
  constructor(private readonly client: ClaudeClient = claudeClient) {}

  async run(ctx: StageRunContext): Promise<{ summary: string }> {
    const project = await getProject(ctx.projectId);
    const { systemPromptAppend, userPrompt } = await assembleImplementationContext(project, ctx.loopId, {
      rejectionNotes: ctx.rejectionNotes,
    });

    const submissionsServer = buildImplementationCompletionServer({ projectId: ctx.projectId, loopId: ctx.loopId });
    const cwd = paths.codeDir(ctx.projectId);

    // Captured so a rejection can hard-reset code/ back to exactly this point
    // (right after the approved agent team was promoted) rather than guessing
    // "the commit before this one".
    const preStageSha = await currentSha(cwd);
    await fs.mkdir(paths.implementationDir(ctx.projectId, ctx.loopId), { recursive: true });
    await fs.writeFile(paths.implementationPreStageShaPath(ctx.projectId, ctx.loopId), preStageSha, 'utf8');

    const result = await this.client.run({
      prompt: userPrompt,
      options: {
        cwd,
        // Real coding work benefits from Claude Code's baseline conventions-awareness,
        // unlike the other three (document-producing) stages, which use a fully custom prompt.
        systemPrompt: { type: 'preset', preset: 'claude_code', append: systemPromptAppend },
        tools: IMPLEMENTATION_TOOLS,
        allowedTools: [...IMPLEMENTATION_TOOLS, MARK_IMPLEMENTATION_COMPLETE_MCP_NAME],
        // Full autonomy per the user's explicit decision — no per-tool allowlist gating,
        // since nobody is watching this stage in real time.
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        maxTurns: config.stageBudgets.IMPLEMENTATION.maxTurns,
        mcpServers: { submissions: submissionsServer },
        // Relies on the Agent SDK's normal filesystem-based subagent discovery of
        // code/.claude/agents/*.md (populated by promotion) — deliberately NOT passing
        // a programmatic `agents` option here.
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

    // .claude/agents/ churn was already committed separately by promotion, so exclude
    // it here — this diff is specifically "what did the Implementation stage change".
    const diff = await diffSince(cwd, preStageSha, ['.claude/agents']);
    await fs.writeFile(paths.implementationChangesDiffPath(ctx.projectId, ctx.loopId), diff, 'utf8');

    eventBus.publish({
      type: 'cost',
      projectId: ctx.projectId,
      loopId: ctx.loopId,
      stage: ctx.stage,
      data: { costUsd: result.costUsd, numTurns: result.numTurns },
    });
    logger.info(
      { projectId: ctx.projectId, loopId: ctx.loopId, costUsd: result.costUsd, diffBytes: diff.length },
      'implementation stage finished',
    );

    return {
      summary: `Implementation completed after ${result.numTurns} turn(s), $${result.costUsd.toFixed(4)}. Diff captured (${diff.length} bytes).`,
    };
  }
}
