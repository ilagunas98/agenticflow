import { claudeClient, type ClaudeClient } from '../claude/client.js';
import {
  buildBugReportsServer,
  SUBMIT_BUG_REPORTS_MCP_NAME,
} from '../claude/tools/submissionTools.js';
import { truncateForPrompt } from '../claude/promptBudget.js';
import { config } from '../config.js';
import { eventBus } from '../events/bus.js';
import { currentSha, hasCommits } from '../git/gitClient.js';
import { listOpenBugEntries } from '../projects/ideationStore.js';
import * as paths from '../projects/paths.js';
import { getProject, projectExists } from '../projects/projectStore.js';
import type { BugReportsSubmission } from '../projects/schemas.js';
import { logger } from '../utils/logger.js';
import { recordBugHuntFailure, recordBugReports } from './bugHuntStore.js';

const BUG_HUNT_TOOLS = ['Read', 'Grep', 'Glob'];

/** Cap on the "known open bugs" list inlined into the prompt, mirroring the
 *  spirit of promptBudget.ts's other inline caps — this list is meant to steer
 *  the model away from resubmitting, not to be a complete ledger. */
const MAX_KNOWN_BUGS_CHARS = 6_000;

/** Cap on the error text that reaches the SSE payload (and therefore a
 *  browser). A failed SDK call's message can be enormous. */
const MAX_EVENT_ERROR_CHARS = 500;

/**
 * The outcome of one Bug Hunt run, published as the `bug_hunt_ready` payload on
 * every terminal path. Internal: the event payload is the public surface, and
 * `run()` still resolves to `void`.
 */
interface BugHuntOutcome {
  ok: boolean;
  count: number;
  costUsd?: number;
  headSha?: string;
  /** Set when the run ended without scanning — currently only 'no-commits'. */
  skipped?: 'no-commits';
  /** Present only when ok === false. Already capped to MAX_EVENT_ERROR_CHARS. */
  error?: string;
}

function describeRunFailure(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.length > MAX_EVENT_ERROR_CHARS
    ? `${message.slice(0, MAX_EVENT_ERROR_CHARS)}…`
    : message;
}

/**
 * The single publish site for `bug_hunt_ready`. Every terminal path of a run
 * that got past the in-flight guard goes through here exactly once, because
 * this event is the frontend's only completion signal — a failure that
 * published nothing left the UI spinning forever.
 */
function publishOutcome(projectId: string, outcome: BugHuntOutcome): void {
  eventBus.publish({ type: 'bug_hunt_ready', projectId, data: outcome });
  if (!outcome.ok) logger.warn({ projectId, error: outcome.error }, 'Bug Hunt scan failed');
}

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
    // `listOpenBugEntries` is the shared definition of "open bug" — the same one
    // the Bug Fix stage's work list uses, so the do-not-resubmit list here and
    // the queue there can never disagree.
    const openBugs = await listOpenBugEntries(projectId);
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
 * guard for an empty repo; `headSha` is resolved once, before the SDK call, and
 * recorded purely for provenance — in `last-bug-hunt.json` on success and, via
 * run()'s `provenance` handoff, in `last-bug-hunt-error.json` and the failure
 * event on a run that died mid-scan.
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
    // Filled in by doRun the moment HEAD is resolved, so a failure can still
    // name the commit the run died on — the outcome object doRun returns only
    // exists on the paths that *succeeded*, and provenance is most useful
    // exactly when the run did not. Stays undefined when the run failed before
    // (or while) resolving HEAD, in which case no sha is recorded at all.
    const provenance: { headSha?: string } = {};
    return (
      this.doRun(projectId, provenance)
        // Release the slot BEFORE publishing: a UI that re-triggers a hunt on
        // receiving the completion event must not race a stale in-flight flag
        // into a spurious 409.
        .finally(() => {
          this.inFlight.delete(projectId);
        })
        .then((outcome) => publishOutcome(projectId, outcome))
        .catch(async (err: unknown) => {
          const error = describeRunFailure(err);
          // Durable, so the "Last hunt: …" line survives a reload. Never throws.
          await recordBugHuntFailure(projectId, error, provenance.headSha);
          publishOutcome(projectId, {
            ok: false,
            count: 0,
            error,
            ...(provenance.headSha ? { headSha: provenance.headSha } : {}),
          });
          // Rethrow: the route's `void runPromise.catch(...)` warn log and
          // triggerBugHunt's own .catch both depend on this rejecting.
          throw err;
        })
    );
  }

  private async doRun(projectId: string, provenance: { headSha?: string }): Promise<BugHuntOutcome> {
    const codeDir = paths.codeDir(projectId);
    if (!(await hasCommits(codeDir))) {
      logger.info({ projectId }, 'code/ has no commits; skipping Bug Hunt scan');
      // Nothing was scanned, so no last-run record is written — only the event.
      return { ok: true, count: 0, skipped: 'no-commits' };
    }

    const headSha = await currentSha(codeDir);
    // Hand the sha to run()'s failure path immediately: everything below this
    // line can throw, and a failure record that names the commit it died on is
    // the whole reason the sha is captured before the SDK call.
    provenance.headSha = headSha;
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

    logger.info(
      { projectId, bugsFound: recorded.length, costUsd: result.costUsd, headSha },
      'Bug Hunt scan finished',
    );

    // The publish happens in run(), not here, so every terminal path emits
    // exactly one bug_hunt_ready.
    return { ok: true, count: recorded.length, costUsd: result.costUsd, headSha };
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
