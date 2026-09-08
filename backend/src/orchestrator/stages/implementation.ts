import fs from 'node:fs/promises';
import { extractAgentInvocations, summarizeAgentInvocations } from '../../claude/agentInvocations.js';
import { computeAgentTeamUtilization } from '../../claude/agentTeamUtilization.js';
import { claudeClient, StageSubmissionMissingError, type ClaudeClient } from '../../claude/client.js';
import { assembleImplementationContext } from '../../claude/contextAssembly.js';
import { recordSession } from '../../claude/sessionIndex.js';
import {
  buildImplementationCompletionServer,
  MARK_IMPLEMENTATION_COMPLETE_MCP_NAME,
  MARK_IMPLEMENTATION_COMPLETE_TOOL,
} from '../../claude/tools/submissionTools.js';
import { currentSha, diffSince, diffStatSince } from '../../git/gitClient.js';
import * as paths from '../../projects/paths.js';
import { getProject } from '../../projects/projectStore.js';
import { agentTeamManifestSchema } from '../../projects/schemas.js';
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

const IMPLEMENTATION_TOOLS = ['Read', 'Write', 'Edit', 'Bash', 'Grep', 'Glob', 'Agent'];

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

export class ImplementationStageHandler implements StageHandler {
  constructor(private readonly client: ClaudeClient = claudeClient) {}

  async run(ctx: StageRunContext): Promise<StageRunResult> {
    const project = await getProject(ctx.projectId);
    const { systemPromptAppend, userPrompt } = await assembleImplementationContext(project, ctx.loopId, {
      rejectionNotes: ctx.rejectionNotes,
    });

    const submissionsServer = buildImplementationCompletionServer({ projectId: ctx.projectId, loopId: ctx.loopId });
    const cwd = paths.codeDir(ctx.projectId);

    // Captured so a rejection can hard-reset code/ back to exactly this point
    // (right after the approved agent team was promoted) rather than guessing
    // "the commit before this one". On a resume, the sha from the interrupted
    // run is kept — the resumed session continues on top of whatever it already
    // did, so the pre-stage point is still the original one.
    const preStageShaPath = paths.implementationPreStageShaPath(ctx.projectId, ctx.loopId);
    await fs.mkdir(paths.implementationDir(ctx.projectId, ctx.loopId), { recursive: true });
    let preStageSha: string;
    if (ctx.resumeSessionId && (await pathExists(preStageShaPath))) {
      preStageSha = (await fs.readFile(preStageShaPath, 'utf8')).trim();
    } else {
      preStageSha = await currentSha(cwd);
      await fs.writeFile(preStageShaPath, preStageSha, 'utf8');
    }

    const result = await this.client.run({
      prompt: userPrompt,
      options: {
        cwd,
        // Real coding work benefits from Claude Code's baseline conventions-awareness,
        // unlike the other three (document-producing) stages, which use a fully custom prompt.
        // `excludeDynamicSections` strips the per-user sections (cwd, auto-memory,
        // git status) from the preset so the cacheable prefix stays byte-stable
        // across runs and projects; the SDK re-injects them as the first user
        // message, so nothing is lost. Note this option is a no-op for a
        // plain-string systemPrompt, which is why only this stage sets it.
        systemPrompt: {
          type: 'preset',
          preset: 'claude_code',
          append: systemPromptAppend,
          excludeDynamicSections: true,
        },
        tools: IMPLEMENTATION_TOOLS,
        allowedTools: [...IMPLEMENTATION_TOOLS, MARK_IMPLEMENTATION_COMPLETE_MCP_NAME],
        // Full autonomy per the user's explicit decision — no per-tool allowlist gating,
        // since nobody is watching this stage in real time.
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        mcpServers: { submissions: submissionsServer.server },
        // Only project-scoped settings. Omitting this loads the *operator's*
        // ~/.claude settings into every run, which makes a stage's prompt depend
        // on which machine the server happens to run on and silently invalidates
        // the shared cache prefix.
        settingSources: ['project' as const],
        // Relies on the Agent SDK's normal filesystem-based subagent discovery of
        // code/.claude/agents/*.md (populated by promotion) — deliberately NOT passing
        // a programmatic `agents` option here.
        ...writeConfinementOptions(ctx, cwd),
        ...(ctx.model ? { model: ctx.model } : {}),
        ...resumeOptions(ctx),
      },
      onMessage: streamToEventBus(ctx),
    });

    await recordSession(ctx.projectId, ctx.loopId, ctx.stage, result.sessionId, cwd);

    // .claude/agents/ churn was already committed separately by promotion, so exclude
    // it here — this diff is specifically "what did the Implementation stage change".
    const diff = await diffSince(cwd, preStageSha, ['.claude/agents']);
    await fs.writeFile(paths.implementationChangesDiffPath(ctx.projectId, ctx.loopId), diff, 'utf8');
    // The diffstat alongside it: tiny, and it still describes the whole change
    // when Bug Fix has to truncate the diff body to fit its prompt budget.
    const diffStat = await diffStatSince(cwd, preStageSha, ['.claude/agents']);
    await fs.writeFile(paths.implementationChangesStatPath(ctx.projectId, ctx.loopId), diffStat, 'utf8');

    // Written unconditionally, even when empty — Bug Fix (or a reviewer) needs
    // to be able to tell "no delegation happened" from "we didn't check".
    const agentInvocations = extractAgentInvocations(result.messages);
    await fs.writeFile(
      paths.implementationAgentInvocationsPath(ctx.projectId, ctx.loopId),
      JSON.stringify(agentInvocations, null, 2),
      'utf8',
    );

    // Compares that delegation data against Agent Design's proposed team.
    // Reading the staged manifest is defensive by design: it may be missing,
    // unreadable, or shaped unexpectedly (an old loop, a promotion that never
    // ran, a corrupt file), and none of that may turn a successful, paid
    // Implementation run into a failure over a side-artifact — so any error
    // here is caught and only logged, falling back to an empty proposed list.
    try {
      let proposedAgentNames: string[] = [];
      try {
        const manifestRaw = await fs.readFile(
          paths.agentTeamManifestPath(ctx.projectId, ctx.loopId),
          'utf8',
        );
        const manifest = agentTeamManifestSchema.parse(JSON.parse(manifestRaw));
        proposedAgentNames = manifest.agents.map((agent) => agent.name);
      } catch (manifestError) {
        logger.warn(
          { projectId: ctx.projectId, loopId: ctx.loopId, err: manifestError },
          'could not read staged agent-team manifest; treating proposed agent team as empty',
        );
      }

      const agentTeamUtilization = computeAgentTeamUtilization(proposedAgentNames, agentInvocations);
      await fs.writeFile(
        paths.implementationAgentTeamUtilizationPath(ctx.projectId, ctx.loopId),
        JSON.stringify(agentTeamUtilization, null, 2),
        'utf8',
      );
    } catch (utilizationError) {
      logger.warn(
        { projectId: ctx.projectId, loopId: ctx.loopId, err: utilizationError },
        'failed to compute/write agent-team-utilization.json; continuing without it',
      );
    }

    if (!submissionsServer.wasSubmitted()) {
      throw new StageSubmissionMissingError(
        MARK_IMPLEMENTATION_COMPLETE_TOOL,
        result.sessionId,
        result.costUsd,
        result.tokens,
        detectRateLimitHint(result.messages),
      );
    }

    // Enriches the completion.json the model's own tool call just wrote with a
    // computed summary of its delegation activity. Best-effort by design: this
    // runs after the stage is already known to have succeeded (and been billed),
    // so a read/parse/write failure here must never turn that success into a
    // failure — it's only logged.
    try {
      const agentInvocationsSummary = summarizeAgentInvocations(agentInvocations);
      const completionPath = paths.implementationCompletionPath(ctx.projectId, ctx.loopId);
      const existing = JSON.parse(await fs.readFile(completionPath, 'utf8')) as Record<string, unknown>;
      await fs.writeFile(
        completionPath,
        JSON.stringify({ ...existing, agentInvocationsSummary }, null, 2),
        'utf8',
      );
    } catch (summaryError) {
      logger.warn(
        { projectId: ctx.projectId, loopId: ctx.loopId, err: summaryError },
        'failed to enrich implementation completion.json with agent invocations summary; continuing without it',
      );
    }

    publishCost(ctx, result);
    logger.info(
      {
        projectId: ctx.projectId,
        loopId: ctx.loopId,
        costUsd: result.costUsd,
        diffBytes: diff.length,
        agentInvocationCount: agentInvocations.length,
      },
      'implementation stage finished',
    );

    return {
      summary:
        `Implementation completed ${runSuffix(result, Boolean(ctx.resumeSessionId))} ` +
        `Diff captured (${diff.length} bytes).`,
      costUsd: result.costUsd,
      tokens: result.tokens,
    };
  }
}
