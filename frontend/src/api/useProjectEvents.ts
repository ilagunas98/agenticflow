import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { sseUrl } from './client';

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
  | 'remote_push'
  | 'mirror_sync'
  // Server-wide, published with projectId '*'. The GUI polls /api/app/update
  // rather than subscribing, so nothing listens for it — it is here to keep this
  // union in step with events/bus.ts.
  | 'app_update'
  | 'retention_pruned'
  // A stage wrote outside its own code/ tree and left the checkout the server
  // runs from dirty — which blocks syncMirror and hides the pending app update.
  // Payload: `{ at, loopId, stage, repoPath, paths }`.
  | 'stray_write_detected'
  // Task Scheduler (orchestrator/scheduler.ts). Payload shapes mirror
  // events/bus.ts's PipelineEventType exactly — keep the two in sync.
  | 'schedule_created'
  | 'schedule_cancelled'
  | 'schedule_fired'
  | 'retry_suggested'
  // Terminal for this project: the directory is gone by the time it arrives.
  | 'project_deleted';

export interface PipelineEvent {
  type: PipelineEventType;
  projectId: string;
  loopId?: string;
  stage?: string;
  data?: unknown;
  ts: string;
}

const MAX_BUFFERED_EVENTS = 300;

const STATE_CHANGING_EVENTS = new Set<PipelineEventType>([
  'stage_started',
  'stage_completed',
  'review_required',
  'error',
  'loop_completed',
]);

/**
 * Subscribes to a project's SSE stream. Auto-reconnects (native EventSource
 * behavior). Live deltas patch/invalidate the React Query cache for that
 * project's state, and are also buffered locally for LiveOutputStream to render.
 */
export function useProjectEvents(projectId: string | undefined) {
  const queryClient = useQueryClient();
  const [events, setEvents] = useState<PipelineEvent[]>([]);
  const [connected, setConnected] = useState(false);
  // Latches: once the project is deleted there is nothing to reconnect to.
  const [deleted, setDeleted] = useState(false);
  const sourceRef = useRef<EventSource | null>(null);

  useEffect(() => {
    if (!projectId) return;
    setEvents([]);

    const source = new EventSource(sseUrl(`/api/projects/${projectId}/events`));
    sourceRef.current = source;

    source.onopen = () => setConnected(true);
    source.onerror = () => setConnected(false);

    const handle = (raw: MessageEvent<string>) => {
      let event: PipelineEvent;
      try {
        event = JSON.parse(raw.data) as PipelineEvent;
      } catch {
        return;
      }
      setEvents((prev) => [...prev.slice(-(MAX_BUFFERED_EVENTS - 1)), event]);

      if (STATE_CHANGING_EVENTS.has(event.type)) {
        void queryClient.invalidateQueries({ queryKey: ['state', projectId] });
        void queryClient.invalidateQueries({ queryKey: ['projects'] });
      }
      // A finished loop frees the ideation inbox to start the next one, and a
      // finished repo scan drops new suggestions into it.
      if (event.type === 'loop_completed' || event.type === 'suggestions_ready') {
        void queryClient.invalidateQueries({ queryKey: ['ideation', projectId] });
      }
      // A push (manual or auto on loop completion) doesn't change pipeline state —
      // it's not in STATE_CHANGING_EVENTS — but it does change what the remote
      // panel and the project list's "has remote" badge should show.
      // A mirror sync can fast-forward code/ underneath the panel, so it
      // refreshes the same views a push does.
      if (event.type === 'remote_push' || event.type === 'mirror_sync') {
        void queryClient.invalidateQueries({ queryKey: ['remote', projectId] });
        void queryClient.invalidateQueries({ queryKey: ['projects'] });
      }
      // The project is gone. Close our own stream rather than letting the
      // browser retry against an id that will now 404, and let the page react.
      if (event.type === 'project_deleted') {
        source.close();
        sourceRef.current = null;
        setDeleted(true);
        void queryClient.invalidateQueries({ queryKey: ['projects'] });
      }
      // An automatic prune at loop close can invalidate a preview an open tab
      // is already showing (e.g. a "would prune" list that's just been pruned).
      if (event.type === 'retention_pruned') {
        void queryClient.invalidateQueries({ queryKey: ['retention', projectId] });
      }
      // A scheduled task being created/cancelled/fired, or a new retry
      // suggestion appearing, all change what SchedulePanel/RetrySuggestionPanel
      // should show — SSE is the source of truth here, not polling.
      if (
        event.type === 'schedule_created' ||
        event.type === 'schedule_cancelled' ||
        event.type === 'schedule_fired' ||
        event.type === 'retry_suggested'
      ) {
        void queryClient.invalidateQueries({ queryKey: ['schedule', projectId] });
      }
    };

    const types: PipelineEventType[] = [
      'stage_started',
      'tool_use',
      'text',
      'stage_completed',
      'review_required',
      'error',
      'cost',
      'loop_completed',
      'suggestions_ready',
      'remote_push',
      'mirror_sync',
      'project_deleted',
      'retention_pruned',
      'schedule_created',
      'schedule_cancelled',
      'schedule_fired',
      'retry_suggested',
    ];
    for (const type of types) source.addEventListener(type, handle);

    return () => {
      for (const type of types) source.removeEventListener(type, handle);
      source.close();
      sourceRef.current = null;
    };
  }, [projectId, queryClient]);

  return { events, connected, deleted };
}
