import { claudeClient, type ClaudeClient } from './client.js';
import { buildCommitMessageServer, SUBMIT_COMMIT_MESSAGE_MCP_NAME } from './tools/submissionTools.js';
import { config } from '../config.js';
import { gitClient } from '../git/gitClient.js';
import * as paths from '../projects/paths.js';
import { getProject } from '../projects/projectStore.js';
import type { CommitMessageSubmission } from '../projects/schemas.js';
import { logger } from '../utils/logger.js';

const COMMIT_MESSAGE_TOOLS = ['Read', 'Grep', 'Glob'];

// The diff is the whole input to this call, and a stage can leave a very large
// working tree behind. Truncate hard rather than paying for (or blowing the
// context on) a 40k-line diff — the file list plus a representative slice is
// enough to write a subject line, and the fallback covers the rest.
const MAX_DIFF_CHARS = 24_000;

function truncate(text: string, max = MAX_DIFF_CHARS): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n\n[... diff truncated at ${max} characters ...]`;
}

/** `subject` + blank line + `body`, which is the shape git itself expects. */
export function formatCommitMessage(submission: CommitMessageSubmission): string {
  const subject = submission.subject.trim().replace(/\.$/, '');
  const body = submission.body.trim();
  return body ? `${subject}\n\n${body}` : subject;
}

/**
 * The message used whenever Claude can't be asked or doesn't answer: no
 * generator registered, the call failed, the budget ran out, or it ended
 * without calling the tool. Mechanical but honest — it never claims to
 * describe *why* anything changed.
 */
export async function mechanicalCommitMessage(cwd: string, files: string[]): Promise<string> {
  let stat = '';
  try {
    stat = (await gitClient(cwd).raw(['diff', '--stat', 'HEAD'])).trim();
  } catch {
    // A repo with no commits yet has no HEAD to diff against; the file list
    // below still describes the change perfectly well.
  }
  const subject = `chore: commit ${files.length} uncommitted change${files.length === 1 ? '' : 's'} from code/`;
  const fileList = files
    .slice(0, 20)
    .map((f) => `- ${f}`)
    .join('\n');
  const more = files.length > 20 ? `\n- ... and ${files.length - 20} more` : '';
  return [subject, '', fileList + more, stat ? `\n${stat}` : ''].join('\n').trimEnd();
}

/**
 * One cheap, read-only Claude call that turns a dirty working tree into a
 * commit message. Modelled on watcher/suggestionGenerator.ts: small model,
 * read-only tools, a capture-only submit tool, and an injectable
 * `ClaudeClient` so tests never spawn a subprocess.
 *
 * This runs against a tree that is about to be published, so it is read-only
 * in the strongest sense available — `Write`/`Edit`/`Bash` are explicitly
 * disallowed on top of the allowlist.
 */
export class CommitMessageGenerator {
  constructor(private readonly client: ClaudeClient = claudeClient) {}

  async generate(projectId: string, files: string[]): Promise<string> {
    const cwd = paths.codeDir(projectId);
    const project = await getProject(projectId);

    let diff = '';
    try {
      // `HEAD` diff covers tracked modifications; untracked files show up in
      // the file list rather than the diff, which is enough to name them.
      diff = await gitClient(cwd).raw(['diff', 'HEAD']);
    } catch {
      diff = '';
    }

    let captured: CommitMessageSubmission | undefined;
    const server = buildCommitMessageServer((submission) => {
      captured = submission;
    });

    const systemPrompt = [
      'You write git commit messages for an automated project pipeline. You will be shown the uncommitted ' +
        'changes in a repository. Read whatever files you need to understand what the change actually does, ' +
        'then write one commit message describing it. Follow the repository\'s existing commit style. Write ' +
        'in the imperative mood, describe the change and its purpose rather than listing files, and never ' +
        'invent motivation you cannot see in the diff. You have read-only access; do not modify anything. ' +
        'When you are done, call `submit_commit_message` exactly once — that is the only way to finish.',
      `## Project\n\n**${project.name}**\n\n${project.description}`,
    ].join('\n\n---\n\n');

    const userPrompt = [
      `## Uncommitted files (${files.length})`,
      files.map((f) => `- ${f}`).join('\n'),
      diff ? `\n## Diff against HEAD\n\n\`\`\`diff\n${truncate(diff)}\n\`\`\`` : '',
      '\nWrite the commit message and submit it via submit_commit_message.',
    ].join('\n');

    const result = await this.client.run({
      prompt: userPrompt,
      options: {
        cwd,
        systemPrompt,
        model: config.suggestionsModel,
        tools: COMMIT_MESSAGE_TOOLS,
        allowedTools: [...COMMIT_MESSAGE_TOOLS, SUBMIT_COMMIT_MESSAGE_MCP_NAME],
        disallowedTools: ['Write', 'Edit', 'Bash', 'NotebookEdit'],
        permissionMode: 'dontAsk',
        maxTurns: config.commitMessageMaxTurns,
        mcpServers: { submissions: server },
      },
    });

    if (!captured) {
      throw new Error('commit message generation ended without calling submit_commit_message');
    }
    logger.info({ projectId, costUsd: result.costUsd, files: files.length }, 'commit message generated');
    return formatCommitMessage(captured);
  }
}

// --- Registration, mirroring watcher/suggestionGenerator.ts ---
// Nothing is registered until index.ts does it, so the test suite and the seed
// scripts always take the mechanical fallback instead of spawning Claude.

let registered: CommitMessageGenerator | undefined;

export function registerCommitMessageGenerator(generator: CommitMessageGenerator): void {
  registered = generator;
}

export function getCommitMessageGenerator(): CommitMessageGenerator | undefined {
  return registered;
}

/**
 * The message for this commit, generated if a generator is registered and the
 * call works, mechanical otherwise. Never throws: a push must not fail
 * because the thing that names the commit was unavailable.
 */
export async function buildCommitMessage(projectId: string, cwd: string, files: string[]): Promise<string> {
  const generator = getCommitMessageGenerator();
  if (!generator) return mechanicalCommitMessage(cwd, files);
  try {
    return await generator.generate(projectId, files);
  } catch (err) {
    logger.warn({ projectId, err }, 'commit message generation failed; using the mechanical summary');
    return mechanicalCommitMessage(cwd, files);
  }
}
