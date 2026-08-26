import { useEffect, useRef } from 'react';
import type { PipelineEvent } from '../api/useProjectEvents';

function formatEvent(event: PipelineEvent): { icon: string; text: string } {
  switch (event.type) {
    case 'stage_started':
      return { icon: '▶', text: `Started ${event.stage}` };
    case 'text': {
      const text = (event.data as { text?: string } | undefined)?.text ?? '';
      return { icon: '\u{1F4AC}', text };
    }
    case 'tool_use': {
      const data = event.data as { name?: string; input?: unknown } | undefined;
      const name = data?.name ?? 'tool';
      const input = data?.input ? JSON.stringify(data.input).slice(0, 160) : '';
      return { icon: '\u{1F527}', text: `${name}${input ? ` ${input}` : ''}` };
    }
    case 'cost': {
      const data = event.data as { costUsd?: number; numTurns?: number } | undefined;
      return { icon: '\u{1F4B0}', text: `$${data?.costUsd?.toFixed(4) ?? '?'} · ${data?.numTurns ?? '?'} turns` };
    }
    case 'stage_completed':
      return { icon: '✅', text: `Completed → ${event.stage}` };
    case 'review_required':
      return { icon: '\u{1F440}', text: `Awaiting review: ${event.stage}` };
    case 'error': {
      const data = event.data as { reason?: string } | undefined;
      return { icon: '❌', text: data?.reason ?? 'Error' };
    }
    default:
      return { icon: '•', text: JSON.stringify(event.data ?? {}) };
  }
}

export function LiveOutputStream({ events, connected }: { events: PipelineEvent[]; connected: boolean }) {
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ block: 'end' });
  }, [events.length]);

  return (
    <div>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '0.4rem' }}>
        <strong>Live output</strong>
        <span style={{ fontSize: '0.8em', color: connected ? '#16a34a' : '#999' }}>
          {connected ? '● live' : '○ disconnected'}
        </span>
      </div>
      <div
        style={{
          maxHeight: 320,
          overflowY: 'auto',
          background: '#0d1117',
          color: '#c9d1d9',
          borderRadius: 6,
          padding: '0.6rem 0.75rem',
          fontFamily: 'ui-monospace, SFMono-Regular, Consolas, monospace',
          fontSize: '0.82em',
          lineHeight: 1.6,
        }}
      >
        {events.length === 0 && <div style={{ color: '#666' }}>No events yet.</div>}
        {events.map((event, i) => {
          const { icon, text } = formatEvent(event);
          return (
            <div key={i} style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
              <span style={{ opacity: 0.6 }}>{icon}</span> {text}
            </div>
          );
        })}
        <div ref={bottomRef} />
      </div>
    </div>
  );
}
