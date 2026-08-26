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
import { getSuggestionGenerator } from '../../watcher/suggestionGenerator.js';
import { scanRepo } from '../../watcher/repoScanner.js';

const createEntryBody = z.object({
  title: z.string().min(1),
  body: z.string().min(1),
});

const updateEntryBody = z.object({
  title: z.string().min(1).optional(),
  body: z.string().min(1).optional(),
  status: z.enum(['pending', 'archived']).optional(),
});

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
    const body = createEntryBody.parse(request.body);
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
    const body = updateEntryBody.parse(request.body);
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
}
