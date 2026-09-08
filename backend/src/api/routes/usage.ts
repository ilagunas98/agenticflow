import type { FastifyInstance } from 'fastify';
import { getPlanUsage } from '../../claude/planUsageService.js';
import { getModelCatalog } from '../../claude/modelCatalog.js';

/**
 * App-level, always-200, probe-backed reads: plan rate-limit utilization (for
 * the GUI's "cheap window" nudge) and the account's model catalog (for the
 * model picker).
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

  /**
   * The set of models this account can actually select, for the GUI's model
   * picker. Same always-200 contract as /usage above, and for the same reason:
   * every tab with a picker on it may ask, and a server with no probe
   * registered (tests, `dev:stub`, an API-key auth, an SDK rename) must answer
   * a normal "nothing to show" — `{ available: false, models: [] }` — rather
   * than an error. `getModelCatalog()` never throws, so there is nothing to
   * catch here; the picker fails open on `available: false`.
   */
  app.get('/models', async () => getModelCatalog());
}
