import { EventEmitter } from 'node:events';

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
  // published on successful completion, alongside `suggestions_ready`'s
  // publish site pattern. Payload: `{ count, costUsd, headSha }`.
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
    this.emit(full.projectId, full);
    this.emit('*', full);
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
