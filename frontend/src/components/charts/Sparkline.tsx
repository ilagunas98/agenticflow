/**
 * A trend line, sized to sit inside a stat tile.
 *
 * Hand-rolled rather than pulling in a chart library: the three shapes this
 * dashboard needs (this, ProportionBar, Meter) are ~30 lines of SVG each, and a
 * library's real value is axes, legends, tooltips and responsive containers —
 * none of which these use. Adding ~100 KB gz to an already-large bundle for that
 * would be a poor trade.
 */
export interface SparklineProps {
  values: number[];
  width?: number;
  height?: number;
  color?: string;
  /** Spoken description — this is decorative, so one sentence is the whole a11y story. */
  label: string;
}

export function Sparkline({
  values,
  width = 140,
  height = 36,
  color = 'var(--accent-cyan)',
  label,
}: SparklineProps) {
  if (values.length === 0) return null;

  const max = Math.max(...values);
  const min = Math.min(...values);
  const span = max - min || 1;
  const stepX = values.length > 1 ? width / (values.length - 1) : 0;
  const pad = 3;
  const usable = height - pad * 2;

  const points = values.map((v, i) => {
    const x = values.length === 1 ? width / 2 : i * stepX;
    const y = pad + usable - ((v - min) / span) * usable;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });

  const last = values[values.length - 1] ?? 0;
  const lastPoint = points[points.length - 1]?.split(',') ?? ['0', '0'];

  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" style={{ display: 'block' }}>
      <title>{label}</title>
      {values.length > 1 && (
        <polyline
          points={points.join(' ')}
          fill="none"
          stroke={color}
          strokeWidth={1.8}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
      <circle cx={Number(lastPoint[0])} cy={Number(lastPoint[1])} r={2.6} fill={color} />
      {/* The single-point case still deserves to show its value exists. */}
      {values.length === 1 && <title>{`${label}: ${last}`}</title>}
    </svg>
  );
}
