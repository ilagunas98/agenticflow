import fs from 'node:fs/promises';
import { claudeClient, type ClaudeClient } from '../claude/client.js';
import {
  buildSuggestionsServer,
  SUBMIT_SUGGESTIONS_MCP_NAME,
} from '../claude/tools/submissionTools.js';
import { config } from '../config.js';
import { eventBus } from '../events/bus.js';
import * as paths from '../projects/paths.js';
import { getProject } from '../projects/projectStore.js';
import type { SuggestionsSubmission } from '../projects/schemas.js';
import { projectExists } from '../projects/projectStore.js';
import { logger } from '../utils/logger.js';
import { markScanned, scanRepo } from './repoScanner.js';
import { recordSuggestions } from './suggestionStore.js';

const SUGGESTION_TOOLS = ['Read', 'Grep', 'Glob'];

export interface SuggestionRunResult {
  scanned: boolean;
  suggestions: number;
  headSha?: string;
}

async function readIfExists(p: string): Promise<string | undefined> {
  try {
    return await fs.readFile(p, 'utf8');
  } catch {
    return undefined;
  }
}

/**
 * One cheap, read-only Claude call over the commits that landed since the last
 * scan, producing `status: pending` entries in the ideation inbox. This is the
 * "and back to Ideation" half of the loop: a human opens the Ideation page and
 * promotes one of these (or writes their own) to start the next loop.
 *
 * Deliberately read-only and on a small model — it is speculative work, run
 * automatically after every Implementation and Bug Fix stage, and must never be
 * able to touch the repo or cost much.
 */
export class SuggestionGenerator {
  constructor(private readonly client: ClaudeClient = claudeClient) {}

  async run(projectId: string): Promise<SuggestionRunResult> {
    const scan = await scanRepo(projectId);
    if (!scan) {
      logger.info({ projectId }, 'repo scan found nothing new; skipping suggestion generation');
      return { scanned: false, suggestions: 0 };
    }

    const project = await getProject(projectId);
    const knowledgeIndex = await readIfExists(paths.knowledgeIndexPath(projectId));
    const shas = scan.commits.map((c) => c.sha);

    let captured: SuggestionsSubmission | undefined;
    const suggestionsServer = buildSuggestionsServer((submission) => {
      captured = submission;
    });

    const systemPrompt = [
      'You are the repo-watching suggestion generator for AgenticFlow, an automated project pipeline. Recent work just ' +
        'landed in this repository. Read enough of the code to understand what changed, then propose the most ' +
        'valuable follow-up work for the *next* development loop — gaps the change opened, obvious next ' +
        'increments, or debt it introduced. Be selective: a few concrete, high-value suggestions beat a long ' +
        'list of generic ones. You have read-only access; do not attempt to modify anything. When you are ' +
        'done, call `submit_suggestions` exactly once — that is the only way to finish.',
      `## Project\n\n**${project.name}**\n\n${project.description}${
        project.techStack ? `\n\nTech stack: ${project.techStack}` : ''
      }`,
      knowledgeIndex ? `## Accumulated knowledge from prior loops\n\n${knowledgeIndex}` : '',
    ]
      .filter(Boolean)
      .join('\n\n---\n\n');

    const commitList = scan.commits
      .map((c) => `- ${c.sha.slice(0, 8)} ${c.message} (${c.author}, ${c.date})`)
      .join('\n');
    const userPrompt = [
      `## Commits since the last scan${scan.sinceSha ? ` (${scan.sinceSha.slice(0, 8)}..${scan.headSha.slice(0, 8)})` : ''}`,
      commitList,
      scan.diffStat ? `\n## Change summary\n\n\`\`\`\n${scan.diffStat}\n\`\`\`` : '',
      '\nPropose follow-up work and submit it via submit_suggestions.',
    ].join('\n');

    const result = await this.client.run({
      prompt: userPrompt,
      options: {
        cwd: paths.codeDir(projectId),
        systemPrompt,
        model: config.suggestionsModel,
        tools: SUGGESTION_TOOLS,
        allowedTools: [...SUGGESTION_TOOLS, SUBMIT_SUGGESTIONS_MCP_NAME],
        disallowedTools: ['Write', 'Edit', 'Bash', 'NotebookEdit'],
        permissionMode: 'dontAsk',
        maxTurns: config.suggestionsMaxTurns,
        mcpServers: { submissions: suggestionsServer },
      },
    });

    const recorded = captured ? await recordSuggestions(projectId, shas, captured) : [];

    // Only advance the marker once the scan actually produced a result, so a
    // failed run re-examines the same commits next time instead of skipping them.
    await markScanned(projectId, scan.headSha);

    eventBus.publish({
      type: 'suggestions_ready',
      projectId,
      data: { count: recorded.length, costUsd: result.costUsd, headSha: scan.headSha },
    });
    logger.info(
      { projectId, suggestions: recorded.length, costUsd: result.costUsd, commits: scan.commits.length },
      'suggestion generation finished',
    );

    return { scanned: true, suggestions: recorded.length, headSha: scan.headSha };
  }
}

// --- Registration, mirroring the stage-handler pattern in orchestrator.ts ---
// Nothing runs unless index.ts registers a generator, which keeps the test suite
// (and the seed script) from ever spawning a real Claude subprocess for this.

let registered: SuggestionGenerator | undefined;

export function registerSuggestionGenerator(generator: SuggestionGenerator): void {
  registered = generator;
}

export function getSuggestionGenerator(): SuggestionGenerator | undefined {
  return registered;
}

/**
 * Fire-and-forget trigger used by the orchestrator after Implementation and Bug
 * Fix complete. Suggestion generation is speculative extra credit — a failure
 * here must never fail or stall the pipeline stage that triggered it.
 */
export function triggerSuggestionScan(projectId: string): void {
  const generator = registered;
  if (!generator) return;
  void (async () => {
    // The project can be deleted between a stage completing and this running.
    // This narrows that race; it does not close it — a subprocess already
    // spawned against the old cwd keeps going until it fails on its own.
    if (!(await projectExists(projectId))) return;
    await generator.run(projectId);
  })().catch((err) => {
    logger.warn({ projectId, err }, 'suggestion generation failed (non-fatal)');
  });
}
