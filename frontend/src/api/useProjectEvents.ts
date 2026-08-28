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
  | 'budget_exceeded'
  | 'loop_completed'
  | 'suggestions_ready'
  | 'remote_push'
  | 'mirror_sync';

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
  'budget_exceeded',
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
    };

    const types: PipelineEventType[] = [
      'stage_started',
      'tool_use',
      'text',
      'stage_completed',
      'review_required',
      'error',
      'cost',
      'budget_exceeded',
      'loop_completed',
      'suggestions_ready',
      'remote_push',
      'mirror_sync',
    ];
    for (const type of types) source.addEventListener(type, handle);

    return () => {
      for (const type of types) source.removeEventListener(type, handle);
      source.close();
      sourceRef.current = null;
    };
  }, [projectId, queryClient]);

  return { events, connected };
}
