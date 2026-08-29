/**
 * `OrchestratorError` lives in its own tiny module rather than in
 * `orchestrator.ts`, specifically so `scheduler.ts` can throw/catch it without
 * creating an import cycle: `orchestrator.ts` imports `createScheduledTask`/
 * `registerStageStarter` from `scheduler.ts` (to wire the DI seam and branch
 * `applyReview`/`startLoop` on a schedule trigger), so `scheduler.ts` must not
 * import anything back from `orchestrator.ts`. Re-exported from
 * `orchestrator.ts` for backward compatibility — every existing caller
 * imports it from there.
 */
export class OrchestratorError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number = 409,
  ) {
    super(message);
    this.name = 'OrchestratorError';
  }
}
