import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { eventBus } from '../../events/bus.js';
import type { ApplyFailureKind } from '../../update/applyUpdate.js';
import {
  getLastUpdateRecord,
  getReleaseNotes,
  getUpdateStatus,
  runUpdate,
} from '../../update/updateService.js';

/**
 * App self-update, mounted at `/api/app` — the first route group that isn't
 * per-project, because an update is about the server itself rather than any one
 * project.
 *
 * Error bodies deliberately match api/routes/remote.ts's `{ error, kind }`
 * shape so the frontend's existing `requestRemote` helper can read `kind` and
 * branch on it, rather than parsing prose.
 */

const applyBody = z.object({
  /** The commit the user was actually shown patch notes for. */
  targetSha: z.string().min(7),
  /** Escape hatch used by the test suite; the server's own config is the default. */
  verifyCommands: z.array(z.string().min(1)).optional(),
});

/**
 * A blocked or superseded update is the caller's to resolve (409, like a
 * non-fast-forward push); code that genuinely doesn't build is the *content*
 * being unprocessable (422). Neither is a server error — nothing went wrong
 * here, the gate did its job.
 */
function statusCodeForKind(kind: ApplyFailureKind | undefined): number {
  switch (kind) {
    case 'blocked':
    case 'target-moved':
    case 'nothing-to-do':
      return 409;
    case 'verification-failed':
    case 'install-failed':
      return 422;
    default:
      return 500;
  }
}

export async function updateRoutes(app: FastifyInstance): Promise<void> {
  /**
   * Polled by every open browser tab, so an unconfigured or up-to-date server
   * is a normal 200 (`{ available: false, ... }`), never a 404 or an error.
   */
  app.get('/update', async (request) => {
    const { refresh } = request.query as { refresh?: string };
    return getUpdateStatus(refresh === 'true');
  });

  /** Patch notes for the pending update; 204 when there is nothing pending. */
  app.get('/update/notes', async (_request, reply) => {
    const notes = await getReleaseNotes();
    if (!notes) {
      reply.code(204);
      return null;
    }
    return notes;
  });

  /** The reconciled record of the last apply — what the GUI polls across the restart. */
  app.get('/update/status', async (_request, reply) => {
    const record = await getLastUpdateRecord();
    if (!record) {
      reply.code(204);
      return null;
    }
    return record;
  });

  /**
   * Verify the incoming commit in a throwaway worktree, then fast-forward onto
   * it. On success this response will usually never reach the client: moving
   * the branch pointer hot-reloads the `tsx watch` process the server runs
   * under. That's expected — the GUI treats a dropped connection as "restarting"
   * and polls `/update/status`, which reconciles against HEAD.
   */
  app.post('/update/apply', async (request, reply) => {
    const body = applyBody.parse(request.body ?? {});
    const result = await runUpdate({ targetSha: body.targetSha, verifyCommands: body.verifyCommands });

    // Published for the server log and any future global stream. The bus is
    // keyed by projectId and this is app-level, so the GUI relies on polling,
    // not on ever seeing this event.
    eventBus.publish({ type: 'app_update', projectId: '*', data: result });

    if (!result.ok) {
      reply.code(statusCodeForKind(result.kind));
      return {
        error: result.error ?? 'The update could not be applied.',
        kind: result.kind,
        blockers: result.blockers,
        verification: result.verification,
        phase: result.phase,
      };
    }
    return result;
  });
}
