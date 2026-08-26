import type { StageStatus } from '../api/client';

const COLORS: Record<StageStatus, string> = {
  pending: '#888',
  running: '#2563eb',
  awaiting_review: '#b45309',
  approved: '#16a34a',
  edited: '#16a34a',
  rejected: '#dc2626',
  failed: '#dc2626',
  failed_interrupted: '#dc2626',
  completed: '#16a34a',
};

export function StatusBadge({ status }: { status: StageStatus }) {
  const color = COLORS[status] ?? '#888';
  return (
    <span
      style={{
        display: 'inline-block',
        padding: '0.15em 0.6em',
        borderRadius: '999px',
        fontSize: '0.8em',
        fontWeight: 600,
        color: '#fff',
        background: color,
        whiteSpace: 'nowrap',
      }}
    >
      {status.replace(/_/g, ' ')}
    </span>
  );
}
