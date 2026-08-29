import type { FastifyInstance } from 'fastify';
import { getPlanUsage } from '../../claude/planUsageService.js';

/**
 * Plan rate-limit utilization, for the GUI's "cheap window" nudge.
 *
 * Deliberately its own module rather than an addition to update.ts, whose
 * header scopes it to self-update — these are unrelated subjects that happen to
 * share the /api/app prefix.
 */
export async function usageRoutes(app: FastifyInstance): Promise<void> {
  /**
   * Always 200, exactly like GET /api/app/update: every open tab polls this, so
   * a server with no probe registered, an API-key auth where plan limits don't
   * apply, or an SDK that renamed the experimental method must all be a normal
   * "nothing to show" answer rather than an error the client has to handle.
   */
  app.get('/usage', async () => getPlanUsage());
}
