/**
 * A single horizontal bar split into labelled segments — how a loop's time or
 * cost divided across its stages.
 *
 * A stacked bar rather than side-by-side bars because the question being asked
 * is "what share of this went where", and shares read better against a common
 * whole than against a shared axis.
 */
export interface Segment {
  key: string;
  value: number;
  color: string;
  label: string;
}

export function ProportionBar({
  segments,
  height = 8,
  label,
}: {
  segments: Segment[];
  height?: number;
  label: string;
}) {
  const total = segments.reduce((sum, s) => sum + Math.max(0, s.value), 0);
  if (total <= 0) return null;

  return (
    <div
      className="proportion-bar"
      role="img"
      aria-label={label}
      title={segments.map((s) => `${s.label}: ${Math.round((s.value / total) * 100)}%`).join(' · ')}
      style={{ height }}
    >
      {segments.map((s) => {
        const pct = (Math.max(0, s.value) / total) * 100;
        if (pct <= 0) return null;
        return (
          <span
            key={s.key}
            className="proportion-seg"
            style={{ width: `${pct}%`, background: s.color }}
          />
        );
      })}
    </div>
  );
}
