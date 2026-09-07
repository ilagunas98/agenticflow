import { claudeClient, type ClaudeClient } from '../claude/client.js';
import {
  buildBugReportsServer,
  SUBMIT_BUG_REPORTS_MCP_NAME,
} from '../claude/tools/submissionTools.js';
import { truncateForPrompt } from '../claude/promptBudget.js';
import { config } from '../config.js';
import { eventBus } from '../events/bus.js';
import { currentSha, hasCommits } from '../git/gitClient.js';
import { listIdeationEntries } from '../projects/ideationStore.js';
import * as paths from '../projects/paths.js';
import { getProject, projectExists } from '../projects/projectStore.js';
import type { BugReportsSubmission } from '../projects/schemas.js';
import { logger } from '../utils/logger.js';
import { recordBugReports } from './bugHuntStore.js';

const BUG_HUNT_TOOLS = ['Read', 'Grep', 'Glob'];

/** Cap on the "known open bugs" list inlined into the prompt, mirroring the
 *  spirit of promptBudget.ts's other inline caps — this list is meant to steer
 *  the model away from resubmitting, not to be a complete ledger. */
const MAX_KNOWN_BUGS_CHARS = 6_000;

export class BugHuntAlreadyRunningError extends Error {
  constructor(projectId: string) {
    super(`A Bug Hunt run is already in progress for project ${projectId}.`);
    this.name = 'BugHuntAlreadyRunningError';
  }
}

export interface BugHuntGenerator {
  /**
   * Runs a full-repo Bug Hunt scan for `projectId`. Must throw
   * `BugHuntAlreadyRunningError` synchronously (before any awaited work) when
   * a run for the same project is already in flight, so a caller that does
   * `try { const p = generator.run(id); ... } catch {}` around the
   * *unawaited* call can observe the conflict without waiting on the scan.
   */
  run(projectId: string): Promise<void>;
}

async function buildKnownOpenBugsSection(projectId: string): Promise<string> {
  try {
    const entries = await listIdeationEntries(projectId);
    const openBugs = entries.filter((e) => e.kind === 'bug' && e.status === 'pending');
    if (openBugs.length === 0) return '';
    const lines = openBugs
      .map((e) => {
        const firstLine = e.body.split('\n').find((l) => l.trim().length > 0) ?? '';
        return `- **${e.title}** — ${firstLine.slice(0, 200)}`;
      })
      .join('\n');
    return truncateForPrompt(lines, MAX_KNOWN_BUGS_CHARS, 'known open bugs list');
  } catch (err) {
    // A malformed or unreadable ideation entry must never crash the scan —
    // degrade to "no known bugs" and proceed.
    logger.warn({ projectId, err }, 'failed to read known open bugs for Bug Hunt prompt (non-fatal)');
    return '';
  }
}

/**
 * On-demand, full-repo Bug Hunt scan. Unlike `SuggestionGenerator` (commit-delta
 * scoped, fired automatically after every stage), this is explicitly triggered
 * by a human via `POST /:id/ideation/bug-hunt` and reads the *whole* tree as it
 * stands right now — it does not consult or advance
 * `watcher/last-scanned-commit.txt`, which stays scoped exclusively to the
 * feature-suggestion pipeline. `hasCommits` is used only as an early-return
 * guard for an empty repo; `headSha` is recorded per-run purely for
 * provenance/bookkeeping in `last-bug-hunt.json`.
 *
 * Read-only, same posture as `SuggestionGenerator`: `Read`/`Grep`/`Glob` only,
 * writes disallowed, `permissionMode: 'dontAsk'`. The system prompt explicitly
 * forbids proposing a fix — describing the bug and its trigger is the whole
 * job; a fix (if any) happens later, only if the finding is promoted into the
 * pipeline.
 */
export class BugHuntGeneratorImpl implements BugHuntGenerator {
  private readonly inFlight = new Set<string>();

  constructor(private readonly client: ClaudeClient = claudeClient) {}

  /**
   * Deliberately NOT declared `async`: the in-flight guard must throw
   * synchronously, before this function ever returns a Promise, so a caller
   * that does `try { const p = generator.run(id); ... } catch {}` around the
   * unawaited call observes the conflict immediately. An `async function`
   * would instead convert even a same-tick throw into a rejected Promise,
   * which a non-awaiting caller cannot see in time to answer 409 vs 202.
   */
  run(projectId: string): Promise<void> {
    if (this.inFlight.has(projectId)) {
      throw new BugHuntAlreadyRunningError(projectId);
    }
    this.inFlight.add(projectId);
    return this.doRun(projectId).finally(() => {
      this.inFlight.delete(projectId);
    });
  }

  private async doRun(projectId: string): Promise<void> {
    const codeDir = paths.codeDir(projectId);
    if (!(await hasCommits(codeDir))) {
      logger.info({ projectId }, 'code/ has no commits; skipping Bug Hunt scan');
      return;
    }

    const headSha = await currentSha(codeDir);
    const project = await getProject(projectId);
    const knownOpenBugs = await buildKnownOpenBugsSection(projectId);

    let captured: BugReportsSubmission | undefined;
    const bugReportsServer = buildBugReportsServer((submission) => {
      captured = submission;
    });

    const systemPrompt = [
      'You are the on-demand Bug Hunt generator for AgenticFlow, an automated project pipeline. You have ' +
        'been asked to read this entire repository looking for real, latent bugs — logic errors, incorrect ' +
        'edge-case handling, race conditions, resource leaks, broken error handling, and similar defects. ' +
        'This is a full-repo review, not scoped to recent changes.\n\n' +
        "For each bug you find, describe ONLY the bug and what triggers or reproduces it. Do NOT propose a " +
        'fix or a fix plan of any kind, even briefly — that happens later, only if this bug is promoted into ' +
        'the pipeline. A submission that includes a fix is out of scope; strip it out before calling the tool.\n\n' +
        'Be selective and concrete: a few verified, high-confidence findings beat a long list of speculative ' +
        'ones. Do not resubmit a bug already listed as a known open bug below. You have read-only access; do ' +
        'not attempt to modify anything. When you are done, call `submit_bug_reports` exactly once, even if ' +
        'you found nothing — that is the only way to finish.',
      `## Project\n\n**${project.name}**\n\n${project.description}${
        project.techStack ? `\n\nTech stack: ${project.techStack}` : ''
      }`,
      knownOpenBugs ? `## Known open bugs — do not resubmit these\n\n${knownOpenBugs}` : '',
    ]
      .filter(Boolean)
      .join('\n\n---\n\n');

    const userPrompt =
      'Read the repository at the current HEAD and hunt for real bugs across the whole tree. ' +
      'When finished, submit your findings via submit_bug_reports.';

    const result = await this.client.run({
      prompt: userPrompt,
      options: {
        cwd: codeDir,
        systemPrompt,
        model: config.bugHuntModel,
        tools: BUG_HUNT_TOOLS,
        allowedTools: [...BUG_HUNT_TOOLS, SUBMIT_BUG_REPORTS_MCP_NAME],
        disallowedTools: ['Write', 'Edit', 'Bash', 'NotebookEdit'],
        permissionMode: 'dontAsk',
        maxTurns: config.bugHuntMaxTurns,
        mcpServers: { submissions: bugReportsServer },
      },
    });

    const recorded = captured ? await recordBugReports(projectId, headSha, captured) : [];

    eventBus.publish({
      type: 'bug_hunt_ready',
      projectId,
      data: { count: recorded.length, costUsd: result.costUsd, headSha },
    });
    logger.info(
      { projectId, bugsFound: recorded.length, costUsd: result.costUsd, headSha },
      'Bug Hunt scan finished',
    );
  }
}

// --- Registration, mirroring watcher/suggestionGenerator.ts's pattern ---
// Nothing runs unless index.ts registers a generator, so the test suite and
// the seed script never spawn a real Claude subprocess for this.

let registered: BugHuntGenerator | undefined;

export function registerBugHuntGenerator(generator: BugHuntGenerator): void {
  registered = generator;
}

export function getBugHuntGenerator(): BugHuntGenerator | undefined {
  return registered;
}

/**
 * Fire-and-forget helper mirroring `triggerSuggestionScan`'s project-existence
 * race-narrowing check. Not currently wired to any automatic trigger — Bug
 * Hunt is explicitly on-demand — but kept available for a future caller (e.g.
 * a scheduled/periodic hunt) that wants the same non-fatal-failure posture.
 */
export function triggerBugHunt(projectId: string): void {
  const generator = registered;
  if (!generator) return;
  void (async () => {
    if (!(await projectExists(projectId))) return;
    await generator.run(projectId);
  })().catch((err) => {
    logger.warn({ projectId, err }, 'Bug Hunt scan failed (non-fatal)');
  });
}
