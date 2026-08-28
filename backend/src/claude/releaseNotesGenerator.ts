import { config } from '../config.js';
import type { ReleaseNotesSubmission } from '../projects/schemas.js';
import type { UpdateCommit } from '../update/updateChecker.js';
import { logger } from '../utils/logger.js';
import { claudeClient, type ClaudeClient } from './client.js';
import { buildReleaseNotesServer, SUBMIT_RELEASE_NOTES_MCP_NAME } from './tools/submissionTools.js';

/**
 * Turns the commits an app update would bring in into patch notes a human can
 * read before deciding to take it.
 *
 * Modelled directly on claude/commitMessageGenerator.ts — small model,
 * read-only tools, a capture-only submit tool, an injectable `ClaudeClient` so
 * tests never spawn a subprocess, and a mechanical fallback that always works.
 *
 * The fallback is the important part: patch notes are decoration on an update,
 * so `buildReleaseNotes` never throws. If Claude can't be asked, the call
 * fails, or it ends without calling the tool, the reader still gets the raw
 * commit list — which is exactly what they'd have had without this module.
 */

const RELEASE_NOTES_TOOLS = ['Read', 'Grep', 'Glob'];

// Commit bodies plus a diffstat are the whole input; a big update can carry a
// lot of both. Truncate hard rather than paying for it, exactly as
// commitMessageGenerator.ts truncates its diff.
const MAX_INPUT_CHARS = 24_000;

function truncate(text: string, max = MAX_INPUT_CHARS): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n\n[... truncated at ${max} characters ...]`;
}

export interface ReleaseNotesInput {
  /** The repo the commits live in — read-only cwd for the Claude call. */
  repoPath: string;
  commits: UpdateCommit[];
  /** `git diff --stat` across the whole range, for a sense of scale. */
  diffStat: string;
}

export interface ReleaseNotes {
  markdown: string;
  /** False when these are the raw commit list rather than a Claude summary. */
  generated: boolean;
  summary?: string;
  breaking?: string[];
}

/** The Claude submission, rendered as the markdown the GUI displays. */
export function formatReleaseNotes(submission: ReleaseNotesSubmission): string {
  const parts: string[] = [submission.summary.trim()];

  if (submission.highlights.length > 0) {
    parts.push(
      ['### What changed', '', ...submission.highlights.map((h) => `- **${h.title}** — ${h.detail}`)].join('\n'),
    );
  }
  if (submission.breaking.length > 0) {
    parts.push(['### Needs your attention', '', ...submission.breaking.map((b) => `- ${b}`)].join('\n'));
  }
  return parts.join('\n\n');
}

/**
 * The notes used whenever Claude can't be asked or doesn't answer. Mechanical
 * but honest: it lists what the commits *say* and never claims to know what
 * they mean.
 */
export function mechanicalReleaseNotes(commits: UpdateCommit[]): ReleaseNotes {
  const lines = commits.map((c) => {
    const body = c.body ? `\n  ${c.body.split('\n').join('\n  ')}` : '';
    return `- \`${c.shortSha}\` ${c.subject}${body}`;
  });
  const markdown = [
    `${commits.length} commit${commits.length === 1 ? '' : 's'} from the update source:`,
    '',
    ...lines,
  ].join('\n');
  return { markdown, generated: false };
}

export class ReleaseNotesGenerator {
  constructor(private readonly client: ClaudeClient = claudeClient) {}

  async generate(input: ReleaseNotesInput): Promise<ReleaseNotes> {
    let captured: ReleaseNotesSubmission | undefined;
    const server = buildReleaseNotesServer((submission) => {
      captured = submission;
    });

    const systemPrompt =
      'You write patch notes for AgenticFlow, a self-hosted app that drives software projects through a ' +
      'Claude-assisted pipeline. You will be shown the commits that a pending update would bring in. Read ' +
      'whatever files you need to understand what they actually change, then write patch notes for the ' +
      'person who operates this app — they will read them to decide whether to install the update. Describe ' +
      'outcomes and behaviour, not file names or refactors. Merge related commits into one point. Never ' +
      'invent a change or a migration you cannot see in the commits. You have read-only access; do not ' +
      'modify anything. When you are done, call `submit_release_notes` exactly once — that is the only way ' +
      'to finish.';

    const commitLog = input.commits
      .map((c) => `### ${c.shortSha} ${c.subject}\n${c.body ? `\n${c.body}\n` : ''}`)
      .join('\n');

    const userPrompt = truncate(
      [
        `## Commits in this update (${input.commits.length}, oldest first)`,
        '',
        commitLog,
        input.diffStat ? `\n## Files changed\n\n\`\`\`\n${input.diffStat}\n\`\`\`` : '',
        '\nWrite the patch notes and submit them via submit_release_notes.',
      ].join('\n'),
    );

    const result = await this.client.run({
      prompt: userPrompt,
      options: {
        cwd: input.repoPath,
        systemPrompt,
        model: config.suggestionsModel,
        tools: RELEASE_NOTES_TOOLS,
        allowedTools: [...RELEASE_NOTES_TOOLS, SUBMIT_RELEASE_NOTES_MCP_NAME],
        disallowedTools: ['Write', 'Edit', 'Bash', 'NotebookEdit'],
        permissionMode: 'dontAsk',
        maxTurns: config.suggestionsMaxTurns,
        mcpServers: { submissions: server },
      },
    });

    if (!captured) {
      throw new Error('release notes generation ended without calling submit_release_notes');
    }
    logger.info({ costUsd: result.costUsd, commits: input.commits.length }, 'release notes generated');
    return {
      markdown: formatReleaseNotes(captured),
      generated: true,
      summary: captured.summary,
      breaking: captured.breaking,
    };
  }
}

// --- Registration, mirroring watcher/suggestionGenerator.ts ---
// Nothing is registered until index.ts does it, so the test suite and the seed
// scripts always take the mechanical commit list instead of spawning Claude.

let registered: ReleaseNotesGenerator | undefined;

export function registerReleaseNotesGenerator(generator: ReleaseNotesGenerator): void {
  registered = generator;
}

export function getReleaseNotesGenerator(): ReleaseNotesGenerator | undefined {
  return registered;
}

/**
 * Patch notes for an update: generated if a generator is registered and the
 * call works, the raw commit list otherwise. **Never throws** — an update must
 * not become un-reviewable because the thing that describes it was unavailable.
 */
export async function buildReleaseNotes(
  input: ReleaseNotesInput,
  generator: ReleaseNotesGenerator | undefined = getReleaseNotesGenerator(),
): Promise<ReleaseNotes> {
  if (!generator) return mechanicalReleaseNotes(input.commits);
  try {
    return await generator.generate(input);
  } catch (err) {
    logger.warn({ err }, 'release notes generation failed; using the commit list');
    return mechanicalReleaseNotes(input.commits);
  }
}
