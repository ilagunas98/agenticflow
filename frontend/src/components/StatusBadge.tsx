import type { StageStatus } from '../api/client';

const STATUS_STYLE: Record<StageStatus, { color: string; bg: string; label?: string; pulse?: boolean }> = {
  pending: { color: 'var(--status-pending)', bg: 'var(--status-pending-soft)' },
  running: { color: 'var(--status-running)', bg: 'var(--status-running-soft)', pulse: true },
  awaiting_review: { color: 'var(--status-review)', bg: 'var(--status-review-soft)', label: 'needs review', pulse: true },
  approved: { color: 'var(--status-success)', bg: 'var(--status-success-soft)' },
  edited: { color: 'var(--status-success)', bg: 'var(--status-success-soft)' },
  rejected: { color: 'var(--status-danger)', bg: 'var(--status-danger-soft)' },
  failed: { color: 'var(--status-danger)', bg: 'var(--status-danger-soft)' },
  failed_interrupted: { color: 'var(--status-danger)', bg: 'var(--status-danger-soft)', label: 'interrupted' },
  completed: { color: 'var(--status-success)', bg: 'var(--status-success-soft)' },
};

export function StatusBadge({ status }: { status: StageStatus }) {
  const style = STATUS_STYLE[status] ?? STATUS_STYLE.pending;
  return (
    <span
      className="badge"
      style={{
        color: style.color,
        background: style.bg,
        borderColor: `color-mix(in srgb, ${style.color} 35%, transparent)`,
      }}
    >
      <span className={`badge-dot${style.pulse ? ' pulse' : ''}`} />
      {style.label ?? status.replace(/_/g, ' ')}
    </span>
  );
}
