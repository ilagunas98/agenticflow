/**
 * The orchestrator's error classes live in this tiny dependency-free module
 * rather than beside the code that throws them, so that modules which need to
 * `extends` or `instanceof` them never have to import a module that imports
 * back. A cycle involving an error class is the bad kind: an `extends` clause
 * is evaluated at module-evaluation time, not lazily on first call, so it
 * breaks on import rather than in a code path a test might miss.
 *
 * Two such cycles are avoided here:
 *
 *  - `orchestrator.ts` imports `createScheduledTask`/`registerStageStarter`
 *    from `scheduler.ts`, so `scheduler.ts` must not import `OrchestratorError`
 *    back from `orchestrator.ts`.
 *  - `loopLifecycle.ts` imports `ensureCodeLevelWithRemote` from
 *    `preLoopSync.ts`, so `preLoopSync.ts` must not import
 *    `LoopLifecycleError` back from `loopLifecycle.ts` — which it must
 *    subclass, for the reason in `PreLoopSyncError`'s own docstring.
 *
 * Both classes are re-exported from their original homes (`orchestrator.ts`
 * and `loopLifecycle.ts`), so every existing import site keeps working and,
 * more importantly, keeps getting the *same class identity* that
 * `instanceof` checks elsewhere depend on.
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

/**
 * Raised by `loopLifecycle.ts` for anything that stops a loop from starting.
 * `api/routes/pipeline.ts`'s `handlePipelineError` branches on it to turn the
 * carried `statusCode` into an HTTP response, so subclasses flow through the
 * route layer with no route changes.
 */
export class LoopLifecycleError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number = 409,
  ) {
    super(message);
    this.name = 'LoopLifecycleError';
  }
}
