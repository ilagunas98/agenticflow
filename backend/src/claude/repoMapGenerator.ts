import { config } from '../config.js';
import {
  buildMechanicalRepoMap,
  isRepoMapStale,
  repoFingerprint,
  writeRepoMap,
} from '../knowledge/repoMap.js';
import * as paths from '../projects/paths.js';
import { getProject, projectExists } from '../projects/projectStore.js';
import type { RepoMapSubmission } from '../projects/schemas.js';
import { logger } from '../utils/logger.js';
import { claudeClient, type ClaudeClient } from './client.js';
import { buildRepoMapServer, SUBMIT_REPO_MAP_MCP_NAME } from './tools/submissionTools.js';

/**
 * Refreshes the project's orientation map with one cheap, read-only Claude call.
 *
 * This is speculative work in the same sense as the suggestion scan: it exists
 * to make *later* stages cheaper, so it must never fail, stall, or slow the
 * pipeline. Every failure path lands on the mechanical map from
 * `knowledge/repoMap.ts`, which is always available.
 *
 * The call is seeded with that mechanical map rather than being told to go and
 * look. Sending a model to survey the tree in order to produce the document
 * whose purpose is to stop models surveying the tree would be self-defeating —
 * it gets the structure for free and spends its turns on interpretation.
 */

const REPO_MAP_TOOLS = ['Read', 'Grep', 'Glob'];

/** Renders a submission into the markdown that goes in every stage prompt. */
export function formatRepoMap(submission: RepoMapSubmission): string {
  const sections: string[] = ['# Repository map', submission.overview.trim()];

  if (submission.entryPoints.length) {
    sections.push(`## Start here\n\n${submission.entryPoints.map((e) => `- \`${e}\``).join('\n')}`);
  }
  if (submission.modules.length) {
    sections.push(
      `## Modules\n\n${submission.modules.map((m) => `- \`${m.path}\` — ${m.purpose}`).join('\n')}`,
    );
  }
  if (submission.conventions.length) {
    sections.push(`## Conventions\n\n${submission.conventions.map((c) => `- ${c}`).join('\n')}`);
  }
  if (submission.gotchas.length) {
    sections.push(`## Gotchas\n\n${submission.gotchas.map((g) => `- ${g}`).join('\n')}`);
  }

  return sections.join('\n\n');
}

export class RepoMapGenerator {
  constructor(private readonly client: ClaudeClient = claudeClient) {}

  async generate(projectId: string): Promise<string> {
    const project = await getProject(projectId);
    const cwd = paths.codeDir(projectId);
    const skeleton = await buildMechanicalRepoMap(projectId);

    let captured: RepoMapSubmission | undefined;
    const server = buildRepoMapServer((submission) => {
      captured = submission;
    });

    const systemPrompt = [
      'You are producing a short orientation map of a code repository. It is injected into the prompt of ' +
        'every later automated stage that works on this repo, so that those stages start oriented instead of ' +
        're-reading the tree from scratch. Optimise for that: name where things live and what the ' +
        'non-obvious rules are, in as few words as carry the meaning. Do not restate the file listing you ' +
        'were given — it is already below. Do not describe what the code should do, only what is there. ' +
        'You have read-only access; do not modify anything. When you are done, call `submit_repo_map` ' +
        'exactly once — that is the only way to finish.',
      `## Project\n\n**${project.name}**\n\n${project.description}${
        project.techStack ? `\n\nTech stack: ${project.techStack}` : ''
      }`,
    ].join('\n\n---\n\n');

    const userPrompt =
      `Here is the mechanically-derived structure of the repository:\n\n${skeleton}\n\n` +
      'Read the few files you need to understand how it fits together — start with the entry points and the ' +
      'largest modules — then submit the map via submit_repo_map.';

    const result = await this.client.run({
      prompt: userPrompt,
      options: {
        cwd,
        systemPrompt,
        model: config.suggestionsModel,
        tools: REPO_MAP_TOOLS,
        allowedTools: [...REPO_MAP_TOOLS, SUBMIT_REPO_MAP_MCP_NAME],
        disallowedTools: ['Write', 'Edit', 'Bash', 'NotebookEdit'],
        permissionMode: 'dontAsk',
        maxTurns: config.repoMapMaxTurns,
        mcpServers: { submissions: server },
        settingSources: ['project' as const],
      },
    });

    if (!captured) {
      throw new Error('repo map generation ended without calling submit_repo_map');
    }
    logger.info({ projectId, costUsd: result.costUsd }, 'repo map generated');
    return formatRepoMap(captured);
  }
}

// --- Registration, mirroring claude/commitMessageGenerator.ts ---
// Nothing is registered until index.ts does it, so the test suite and the seed
// scripts always take the mechanical map instead of spawning Claude.

let registered: RepoMapGenerator | undefined;

export function registerRepoMapGenerator(generator: RepoMapGenerator): void {
  registered = generator;
}

export function getRepoMapGenerator(): RepoMapGenerator | undefined {
  return registered;
}

/**
 * Rebuilds the map for a project whose `code/` has moved on. Returns whether it
 * wrote anything. Never throws — the caller is a fire-and-forget hook on a stage
 * completion, and orientation being unavailable must never fail a loop.
 */
export async function refreshRepoMap(projectId: string): Promise<boolean> {
  if (!config.repoMapEnabled) return false;
  try {
    // Narrows (does not close) the race with a project deleted between a stage
    // completing and this fire-and-forget refresh running.
    if (!(await projectExists(projectId))) return false;
    if (!(await isRepoMapStale(projectId))) return false;

    const fingerprint = await repoFingerprint(projectId);
    if (!fingerprint) return false; // Empty repo — nothing to map.

    const generator = getRepoMapGenerator();
    let markdown: string;
    let generated = false;
    if (generator) {
      try {
        markdown = await generator.generate(projectId);
        generated = true;
      } catch (err) {
        logger.warn({ projectId, err }, 'repo map generation failed; using the mechanical map');
        markdown = await buildMechanicalRepoMap(projectId);
      }
    } else {
      markdown = await buildMechanicalRepoMap(projectId);
    }

    await writeRepoMap(projectId, markdown, {
      generatedAtSha: fingerprint.sha,
      dirty: fingerprint.dirty,
      generated,
    });
    return true;
  } catch (err) {
    logger.warn({ projectId, err }, 'repo map refresh failed');
    return false;
  }
}

/**
 * Fire-and-forget refresh, called from `completeStage` after the two stages that
 * change code. Deliberately not awaited: the map is an optimisation for the next
 * loop, never something a loop waits on.
 */
export function triggerRepoMapRefresh(projectId: string): void {
  void refreshRepoMap(projectId).catch((err) => {
    logger.warn({ projectId, err }, 'repo map refresh trigger failed');
  });
}
