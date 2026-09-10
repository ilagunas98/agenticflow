import { EventEmitter } from 'node:events';
import { logger } from '../utils/logger.js';

export type PipelineEventType =
  | 'stage_started'
  | 'tool_use'
  | 'text'
  | 'stage_completed'
  | 'review_required'
  | 'error'
  | 'cost'
  | 'loop_completed'
  | 'suggestions_ready'
  // On-demand, full-repo Bug Hunt scan (watcher/bugHuntGenerator.ts) —
  // published exactly once per run() that gets past the in-flight guard, on
  // EVERY terminal path: success, skipped (empty repo) and failure. This is
  // the frontend's only completion signal, which is why the failure path
  // publishes too. Payload:
  // `{ ok, count, costUsd?, headSha?, skipped?: 'no-commits', error? }`.
  // A run rejected by the in-flight guard publishes nothing — the caller
  // already gets a 409.
  | 'bug_hunt_ready'
  // Payload: `{ ok, trigger: 'manual' | 'loop_completed', branch?, sha?, error?, kind?,
  // attempts?, retrying? }`. `error` (when present) is already scrubbed by the
  // publishing caller — see git/remoteClient.ts's scrubSecrets. `attempts`/
  // `retrying`/`kind` are emitted by orchestrator/remoteSync.ts's retry loop:
  // an interim event (`retrying: true`) fires once per retryable failure
  // before the next backoff sleep, and a final event (no `retrying`, or
  // `retrying: false`) fires exactly once per triggerRemotePush call, either
  // on success or once retries are exhausted / the failure was fatal. The
  // manual push route (`POST /:id/remote/push`) never retries, so its events
  // never carry `retrying: true`.
  | 'remote_push'
  | 'mirror_sync'
  // Payload: `{ ok, trigger: 'manual' | 'loop_completed', keepLoops,
  // prunedLoopIds, removedSessionKeys, bytesFreed, error? }`.
  | 'retention_pruned'
  // App self-update. Published with projectId '*' since it concerns the server,
  // not a project — the GUI polls /api/app/update rather than subscribing.
  | 'app_update'
  // Task Scheduler (orchestrator/scheduler.ts). NOTE: this union is duplicated
  // by convention in frontend/src/api/useProjectEvents.ts — keep them in sync.
  // Payload: `{ task: ScheduledTask }`.
  | 'schedule_created'
  // Payload: `{ task: ScheduledTask }`.
  | 'schedule_cancelled'
  // Payload: `{ ok: boolean, taskId, loopId, stage, trigger, error? }`.
  | 'schedule_fired'
  // Published after a stage fails via StageSubmissionMissingError while the
  // plan's usage is high (orchestrator/scheduler.ts's
  // maybeSuggestScheduledRetry) — a consent-gated suggestion, never an
  // auto-created ScheduledTask. Payload: `{ suggestion: RetryScheduleSuggestion }`.
  | 'retry_suggested'
  // Workspace guard (orchestrator/strayWriteGuard.ts). A stage left uncommitted
  // changes in the checkout the server runs from, which blocks syncMirror and
  // hides the pending app update. Payload: `StrayWriteReport`.
  | 'stray_write_detected'
  // Terminal for this projectId. Published immediately BEFORE the directory is
  // removed, while subscribers are still attached, so open tabs can close their
  // own EventSource; the bus then drops every listener for the id.
  | 'project_deleted'
  // Autonomous Mode (orchestrator/autonomousMode.ts) — the human-facing toggle
  // (PUT /:id/autonomous) publishes this after the loop-scoped flag is
  // persisted. Payload: `{ enabled: boolean, updatedBy: 'human' | 'system' }`.
  | 'autonomous_mode_changed'
  // Autonomous Mode's GitHub PR integration (orchestrator/autonomousPullRequest.ts),
  // published after an autonomous loop's commit+push+open/find-PR sequence
  // finishes (success or failure) — the PR counterpart to `remote_push`.
  // Payload: `{ ok: boolean, url?: string, number?: number, branch?: string, base?: string, error?: string }`.
  | 'pull_request_opened';

export interface PipelineEvent {
  type: PipelineEventType;
  projectId: string;
  loopId?: string;
  stage?: string;
  data?: unknown;
  ts: string;
}

class EventBus extends EventEmitter {
  publish(event: Omit<PipelineEvent, 'ts'>): void {
    const full: PipelineEvent = { ...event, ts: new Date().toISOString() };
    this.dispatch(full.projectId, full);
    this.dispatch('*', full);
  }

  /**
   * Fan-out with **per-subscriber fault isolation**, deliberately not a plain
   * `emit`. Publishing is a synchronous call made from the middle of pipeline
   * work (a stage transition, a background scan's terminal path, a push retry
   * loop), and `emit` propagates a listener's throw straight back into that
   * caller *and* skips every listener registered after the one that threw. A
   * decorative subscriber must never be able to do either: the SSE route's
   * `send` writes to a socket and `JSON.stringify`s an arbitrary payload, both
   * of which can throw, and the Bug Hunt generator's success path publishes
   * from inside a `.then()` whose `.catch` would otherwise turn a throwing
   * subscriber into a *durable failure record* for a run that succeeded.
   *
   * `rawListeners()` (not `listeners()`) is what keeps `once` semantics intact,
   * and it returns a copy, so a handler that subscribes/unsubscribes during
   * dispatch behaves exactly as it does under `emit`.
   *
   * One deliberate consequence: a projectId of `'error'` no longer takes
   * EventEmitter's special "unhandled 'error' event" path, which would have
   * thrown the event object itself at the publisher.
   */
  private dispatch(key: string, event: PipelineEvent): void {
    for (const listener of this.rawListeners(key)) {
      try {
        (listener as (e: PipelineEvent) => void).call(this, event);
      } catch (err) {
        logger.warn(
          { err, eventType: event.type, projectId: event.projectId, key },
          'event subscriber threw (ignored)',
        );
      }
    }
  }

  subscribe(projectId: string, handler: (event: PipelineEvent) => void): () => void {
    this.on(projectId, handler);
    return () => this.off(projectId, handler);
  }
}

// Fastify's default max-listener warning threshold (10) is too low once several
// browser tabs subscribe to the same project's SSE stream.
export const eventBus = new EventBus();
eventBus.setMaxListeners(100);
