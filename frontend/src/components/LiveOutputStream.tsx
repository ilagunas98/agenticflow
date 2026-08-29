import { useEffect, useRef } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import type { PipelineEvent } from '../api/useProjectEvents';

function formatEvent(event: PipelineEvent): { icon: string; text: string; tone?: string } {
  switch (event.type) {
    case 'stage_started':
      return { icon: '▶', text: `Started ${event.stage}`, tone: 'var(--accent-cyan)' };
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
      const data = event.data as
        | {
            costUsd?: number;
            numTurns?: number;
            tokens?: { inputTokens?: number; cacheReadInputTokens?: number; cacheCreationInputTokens?: number };
            cacheHitRate?: number;
          }
        | undefined;
      const input =
        (data?.tokens?.inputTokens ?? 0) +
        (data?.tokens?.cacheReadInputTokens ?? 0) +
        (data?.tokens?.cacheCreationInputTokens ?? 0);
      // Absent for a run that reported no usage, so show nothing rather than 0.
      const tokenText = input > 0 ? ` · ${Math.round(input / 1000)}k in` : '';
      const cacheText =
        data?.cacheHitRate !== undefined ? ` · ${Math.round(data.cacheHitRate * 100)}% cached` : '';
      return {
        icon: '\u{1F4B0}',
        text: `$${data?.costUsd?.toFixed(4) ?? '?'} · ${data?.numTurns ?? '?'} turns${tokenText}${cacheText}`,
        tone: 'var(--text-tertiary)',
      };
    }
    case 'stage_completed':
      return { icon: '✅', text: `Completed → ${event.stage}`, tone: 'var(--status-success)' };
    case 'review_required':
      return { icon: '\u{1F440}', text: `Awaiting review: ${event.stage}`, tone: 'var(--status-review)' };
    case 'error': {
      const data = event.data as { reason?: string } | undefined;
      return { icon: '❌', text: data?.reason ?? 'Error', tone: 'var(--status-danger)' };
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
    <div className="card card-tight">
      <div className="spread" style={{ marginBottom: 10 }}>
        <span style={{ fontSize: '0.8rem', fontWeight: 700, color: 'var(--text-secondary)' }}>Live output</span>
        <span
          className="row"
          style={{ fontSize: '0.75rem', color: connected ? 'var(--status-success)' : 'var(--text-tertiary)', gap: 6 }}
        >
          <span className={`badge-dot${connected ? ' pulse' : ''}`} style={{ color: 'currentColor' }} />
          {connected ? 'live' : 'disconnected'}
        </span>
      </div>
      <div
        style={{
          maxHeight: 320,
          overflowY: 'auto',
          background: 'var(--bg-inset)',
          border: '1px solid var(--border)',
          borderRadius: 'var(--radius-md)',
          padding: '0.65rem 0.8rem',
          fontFamily: 'var(--font-mono)',
          fontSize: '0.78rem',
          lineHeight: 1.7,
        }}
      >
        {events.length === 0 && <div className="muted">No events yet.</div>}
        <AnimatePresence initial={false}>
          {events.map((event, i) => {
            const { icon, text, tone } = formatEvent(event);
            return (
              <motion.div
                key={i}
                initial={{ opacity: 0, x: -6 }}
                animate={{ opacity: 1, x: 0 }}
                transition={{ duration: 0.22, ease: 'easeOut' }}
                style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', color: tone ?? 'var(--text-secondary)' }}
              >
                <span style={{ opacity: 0.7 }}>{icon}</span> {text}
              </motion.div>
            );
          })}
        </AnimatePresence>
        <div ref={bottomRef} />
      </div>
    </div>
  );
}
