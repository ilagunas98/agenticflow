/**
 * A budget/utilization bar with an explicit ceiling.
 *
 * Turns amber approaching the cap and red at it, because the only reason to look
 * at a budget is to find out whether it is about to stop you.
 */
export function Meter({
  value,
  max,
  label,
  height = 6,
}: {
  value: number;
  max: number;
  label: string;
  height?: number;
}) {
  const ratio = max > 0 ? Math.min(1, value / max) : 0;
  const color =
    ratio >= 1 ? 'var(--status-danger)' : ratio >= 0.8 ? 'var(--status-review)' : 'var(--status-running)';

  return (
    <div
      className="meter"
      role="img"
      aria-label={`${label}: ${Math.round(ratio * 100)}% of budget used`}
      style={{ height }}
    >
      <span className="meter-fill" style={{ width: `${ratio * 100}%`, background: color }} />
    </div>
  );
}
