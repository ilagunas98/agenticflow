import fs from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  createIdeationEntry,
  deleteIdeationEntry,
  getIdeationEntry,
  IdeationEntryNotFoundError,
  listIdeationEntries,
  updateIdeationEntry,
} from '../../projects/ideationStore.js';
import { canStartLoop } from '../../orchestrator/loopLifecycle.js';
import * as paths from '../../projects/paths.js';
import { getSuggestionGenerator } from '../../watcher/suggestionGenerator.js';
import { scanRepo } from '../../watcher/repoScanner.js';
import { BugHuntAlreadyRunningError, getBugHuntGenerator } from '../../watcher/bugHuntGenerator.js';
import { formatZodIssues } from '../validation.js';

const createEntryBody = z.object({
  title: z.string().min(1),
  body: z.string().min(1),
});

const updateEntryBody = z.object({
  title: z.string().min(1).optional(),
  body: z.string().min(1).optional(),
  status: z.enum(['pending', 'archived']).optional(),
});

const createBugReportBody = z.object({
  title: z.string().min(1),
  description: z.string().min(1),
  trigger: z.string().min(1),
});

async function readIfExists(p: string): Promise<string | undefined> {
  try {
    return await fs.readFile(p, 'utf8');
  } catch {
    return undefined;
  }
}

/** Normalized shape of `GET /:id/ideation/bug-hunt/last`'s 200 response. */
interface BugHuntLastRecord {
  ok: boolean;
  at?: string;
  headSha?: string;
  bugsFound?: number;
  error?: string;
}

/**
 * Parses one of the two last-run records. `defaultOk` is what a record with no
 * `ok` field means — `true` for the success file, which pre-dates the field.
 * A missing, unparseable or non-object file yields `undefined` so one corrupt
 * file can never 500 the route or hide the other record.
 */
function parseBugHuntRecord(raw: string | undefined, defaultOk: boolean): BugHuntLastRecord | undefined {
  if (raw === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const record = parsed as Record<string, unknown>;
  return {
    ok: typeof record.ok === 'boolean' ? record.ok : defaultOk,
    ...(typeof record.at === 'string' ? { at: record.at } : {}),
    ...(typeof record.headSha === 'string' ? { headSha: record.headSha } : {}),
    ...(typeof record.bugsFound === 'number' ? { bugsFound: record.bugsFound } : {}),
    ...(typeof record.error === 'string' ? { error: record.error } : {}),
  };
}

/** A missing or unparseable `at` sorts oldest, so a well-formed record wins. */
function bugHuntRecordTime(record: BugHuntLastRecord): number {
  const ms = record.at ? Date.parse(record.at) : Number.NaN;
  return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms;
}

/**
 * The ideation inbox: human-authored ideas and repo-watcher suggestions, listed
 * together. Promoting one into a loop is `POST /:id/loops` with its
 * `ideationEntryId` (see routes/pipeline.ts) — this router only manages the
 * entries themselves.
 */
export async function ideationRoutes(app: FastifyInstance): Promise<void> {
  app.get('/:id/ideation', async (request) => {
    const { id } = request.params as { id: string };
    const [entries, gate] = await Promise.all([listIdeationEntries(id), canStartLoop(id)]);
    return {
      entries: [...entries].reverse(),
      canStartLoop: gate.ok,
      blockedReason: gate.ok ? undefined : gate.reason,
    };
  });

  app.post('/:id/ideation', async (request, reply) => {
    const { id } = request.params as { id: string };
    // safeParse, not parse: a ZodError escaping the handler is a Fastify 500,
    // and a malformed body is a client error (see api/validation.ts).
    const parsed = createEntryBody.safeParse(request.body);
    if (!parsed.success) throw app.httpErrors.badRequest(formatZodIssues(parsed.error));
    const body = parsed.data;
    const entry = await createIdeationEntry(id, { ...body, source: 'human' });
    reply.code(201);
    return entry;
  });

  app.get('/:id/ideation/:entryId', async (request) => {
    const { id, entryId } = request.params as { id: string; entryId: string };
    try {
      return await getIdeationEntry(id, entryId);
    } catch (err) {
      if (err instanceof IdeationEntryNotFoundError) throw app.httpErrors.notFound(err.message);
      throw err;
    }
  });

  app.put('/:id/ideation/:entryId', async (request) => {
    const { id, entryId } = request.params as { id: string; entryId: string };
    const parsed = updateEntryBody.safeParse(request.body);
    if (!parsed.success) throw app.httpErrors.badRequest(formatZodIssues(parsed.error));
    const body = parsed.data;
    try {
      const existing = await getIdeationEntry(id, entryId);
      if (existing.status === 'consumed') {
        throw app.httpErrors.conflict(
          `Ideation entry ${entryId} was already consumed by ${existing.loopId ?? 'a loop'} and is now read-only.`,
        );
      }
      return await updateIdeationEntry(id, entryId, body);
    } catch (err) {
      if (err instanceof IdeationEntryNotFoundError) throw app.httpErrors.notFound(err.message);
      throw err;
    }
  });

  app.delete('/:id/ideation/:entryId', async (request, reply) => {
    const { id, entryId } = request.params as { id: string; entryId: string };
    try {
      const existing = await getIdeationEntry(id, entryId);
      if (existing.status === 'consumed') {
        throw app.httpErrors.conflict(
          `Ideation entry ${entryId} backs loop ${existing.loopId ?? '(unknown)'} and cannot be deleted.`,
        );
      }
      await deleteIdeationEntry(id, entryId);
      reply.code(204);
      return null;
    } catch (err) {
      if (err instanceof IdeationEntryNotFoundError) throw app.httpErrors.notFound(err.message);
      throw err;
    }
  });

  /**
   * Manual trigger for the repo scan that normally fires on its own after
   * Implementation and Bug Fix. Runs in the background — poll the ideation list
   * (or watch the SSE `suggestions_ready` event) for the results.
   */
  app.post('/:id/ideation/scan', async (request, reply) => {
    const { id } = request.params as { id: string };
    const generator = getSuggestionGenerator();
    if (!generator) {
      reply.code(503);
      return { error: 'No suggestion generator is registered on this server (SUGGESTIONS_ENABLED=false?).' };
    }
    const scan = await scanRepo(id);
    if (!scan) {
      return { started: false, reason: 'No new commits in code/ since the last scan.' };
    }
    void generator.run(id).catch((err) => {
      request.log.warn({ err }, 'manual suggestion scan failed');
    });
    reply.code(202);
    return { started: true, commits: scan.commits.length, headSha: scan.headSha };
  });

  /**
   * Bug Fix Mode's human-authored entry point — a distinct path from
   * `POST /:id/ideation` (features): same inbox, `kind: 'bug'` instead of the
   * default `'feature'`, and a fixed body shape (what happened / what
   * triggered it) instead of free-form Markdown.
   */
  app.post('/:id/ideation/bugs', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = createBugReportBody.safeParse(request.body);
    if (!parsed.success) throw app.httpErrors.badRequest(formatZodIssues(parsed.error));
    const body = parsed.data;
    const entryBody = `## What's the bug?\n\n${body.description}\n\n## What triggered it?\n\n${body.trigger}`;
    const entry = await createIdeationEntry(id, {
      title: body.title,
      body: entryBody,
      kind: 'bug',
      source: 'human',
    });
    reply.code(201);
    return entry;
  });

  /**
   * On-demand full-repo Bug Hunt scan (watcher/bugHuntGenerator.ts) — unlike
   * the suggestion scan, this is never triggered automatically; a human asks
   * for it explicitly. Mirrors `/:id/ideation/scan`'s
   * 503-no-generator / fire-in-background / 202 shape, plus a 409 for the
   * generator's own same-project concurrent-run guard.
   *
   * `run()`'s same-project guard throws `BugHuntAlreadyRunningError`
   * synchronously, before any awaited work (`run` is deliberately not
   * declared `async`) — which is what lets this route tell "already running"
   * (409) apart from "accepted, running in background" (202) without blocking
   * the response on the whole scan. That contract is pinned by
   * test/bugHunt.integration.test.ts; if it is ever broken, this route needs
   * a separate synchronous `isRunning(projectId)` check instead.
   */
  app.post('/:id/ideation/bug-hunt', async (request, reply) => {
    const { id } = request.params as { id: string };
    const generator = getBugHuntGenerator();
    if (!generator) {
      reply.code(503);
      return { error: 'No Bug Hunt generator is registered on this server (BUG_HUNT_ENABLED=false?).' };
    }
    try {
      const runPromise = generator.run(id);
      void runPromise.catch((err) => {
        request.log.warn({ err }, 'bug hunt run failed');
      });
    } catch (err) {
      if (err instanceof BugHuntAlreadyRunningError) {
        reply.code(409);
        return { error: err.message };
      }
      throw err;
    }
    reply.code(202);
    return { started: true };
  });

  /**
   * Thin read of the most recent Bug Hunt run's outcome.
   *
   * Two files back this, each overwritten by its own kind of run:
   * `watcher/last-bug-hunt.json` (a success, `{ ok: true, at, headSha,
   * bugsFound }`) and `watcher/last-bug-hunt-error.json` (a failure,
   * `{ ok: false, at, headSha?, error }`). They are separate precisely so a
   * failed run cannot erase the last successful hunt's `bugsFound`, so this
   * route reads both and returns whichever carries the later `at` — most
   * recent wins. A legacy success record written before `ok` existed defaults
   * to `ok: true`. A corrupt file is ignored rather than 500-ing the route.
   * 404 only when neither file exists (or both are unreadable/corrupt).
   *
   * A no-commits skip writes no record at all — nothing was scanned — so it
   * only shows up as a `bug_hunt_ready` SSE event.
   */
  app.get('/:id/ideation/bug-hunt/last', async (request, reply) => {
    const { id } = request.params as { id: string };
    const [successRaw, errorRaw] = await Promise.all([
      readIfExists(paths.lastBugHuntPath(id)),
      readIfExists(paths.lastBugHuntErrorPath(id)),
    ]);

    const records = [
      parseBugHuntRecord(successRaw, true),
      parseBugHuntRecord(errorRaw, false),
    ].filter((r): r is BugHuntLastRecord => r !== undefined);

    if (records.length === 0) {
      reply.code(404);
      return { error: 'No Bug Hunt run found for this project.' };
    }

    let newest = records[0]!;
    for (const record of records.slice(1)) {
      if (bugHuntRecordTime(record) >= bugHuntRecordTime(newest)) newest = record;
    }
    return newest;
  });
}
