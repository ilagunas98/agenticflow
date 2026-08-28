import { EventEmitter } from 'node:events';

export type PipelineEventType =
  | 'stage_started'
  | 'tool_use'
  | 'text'
  | 'stage_completed'
  | 'review_required'
  | 'error'
  | 'cost'
  | 'budget_exceeded'
  | 'loop_completed'
  | 'suggestions_ready'
  // Payload: `{ ok, trigger: 'manual' | 'loop_completed', branch?, sha?, error?, kind? }`.
  // `error` (when present) is already scrubbed by the publishing caller — see
  // git/remoteClient.ts's scrubSecrets.
  | 'remote_push'
  | 'mirror_sync'
  // App self-update. Published with projectId '*' since it concerns the server,
  // not a project — the GUI polls /api/app/update rather than subscribing.
  | 'app_update';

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
