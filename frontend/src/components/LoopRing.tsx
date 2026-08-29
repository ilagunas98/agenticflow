import { STAGES, type Stage, type StageStatus } from '../api/client';

/**
 * The pipeline drawn as what it actually is: a closed loop.
 *
 * The horizontal rail in StageTimeline reads as a track with an end, but the
 * cycle returns to IDEATION and runs again — so the shape itself was telling a
 * small lie. Here the eight stages are eight arcs of one ring: completed arcs
 * are filled, the active arc pulses, and the three review gates are notched
 * because they are the only points where the loop waits for a person. Cost sits
 * in the middle, since "how much has this cost me" and "where is it" are the two
 * questions asked at the same moment.
 */

const REVIEW_GATES = new Set<Stage>(['PLAN_REVIEW', 'AGENT_DESIGN_REVIEW', 'IMPLEMENTATION_REVIEW']);

const GAP_DEG = 4;
const SEG_DEG = 360 / STAGES.length;

function polar(cx: number, cy: number, r: number, deg: number) {
  // -90 so segment 0 starts at 12 o'clock.
  const rad = ((deg - 90) * Math.PI) / 180;
  return { x: cx + r * Math.cos(rad), y: cy + r * Math.sin(rad) };
}

function arcPath(cx: number, cy: number, r: number, startDeg: number, endDeg: number): string {
  const start = polar(cx, cy, r, startDeg);
  const end = polar(cx, cy, r, endDeg);
  const large = endDeg - startDeg > 180 ? 1 : 0;
  return `M ${start.x} ${start.y} A ${r} ${r} 0 ${large} 1 ${end.x} ${end.y}`;
}

export interface LoopRingProps {
  /** Widened from Stage: ProjectSummary types this as a plain string. */
  currentStage: Stage | string;
  /** Null before a project has ever run a stage. */
  currentStatus: StageStatus | null;
  size?: number;
  /** Rendered in the middle. Omit for the compact card variant. */
  centerLabel?: string;
  centerSub?: string;
}

export function LoopRing({
  currentStage,
  currentStatus,
  size = 132,
  centerLabel,
  centerSub,
}: LoopRingProps) {
  // -1 for an unrecognised stage simply means no arc is active, which is the
  // right rendering for a project that hasn't started.
  const activeIndex = STAGES.indexOf(currentStage as Stage);
  const cx = size / 2;
  const cy = size / 2;
  const stroke = Math.max(4, Math.round(size * 0.075));
  const r = cx - stroke / 2 - 2;

  const awaiting = currentStatus === 'awaiting_review';
  const failed = currentStatus === 'failed' || currentStatus === 'failed_interrupted';
  const running = currentStatus === 'running';

  const activeColor = failed
    ? 'var(--status-danger)'
    : awaiting
      ? 'var(--status-review)'
      : running
        ? 'var(--status-running)'
        : 'var(--status-pending)';

  const label = `${String(currentStage).replace(/_/g, ' ').toLowerCase()}${
    currentStatus ? `, ${currentStatus.replace(/_/g, ' ')}` : ''
  }`;

  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      role="img"
      className="loop-ring"
      style={{ display: 'block' }}
    >
      <title>{`Pipeline position: ${label}`}</title>
      {STAGES.map((stage, i) => {
        const start = i * SEG_DEG + GAP_DEG / 2;
        const end = (i + 1) * SEG_DEG - GAP_DEG / 2;
        const isActive = i === activeIndex;
        const isPast = i < activeIndex;
        const isGate = REVIEW_GATES.has(stage);

        return (
          <path
            key={stage}
            d={arcPath(cx, cy, r, start, end)}
            stroke={isActive ? activeColor : isPast ? 'var(--status-success)' : 'var(--border-strong)'}
            strokeWidth={isActive ? stroke + 2 : stroke}
            strokeLinecap="round"
            fill="none"
            opacity={isActive ? 1 : isPast ? 0.75 : 0.5}
            // Gates read as dashed: the loop pauses here for a person.
            strokeDasharray={isGate && !isPast ? '1.5 3.5' : undefined}
            className={isActive && running ? 'loop-ring-active' : undefined}
          />
        );
      })}
      {centerLabel && (
        <text
          x={cx}
          y={centerSub ? cy - 2 : cy + 5}
          textAnchor="middle"
          className="loop-ring-value"
          fill="var(--text-primary)"
        >
          {centerLabel}
        </text>
      )}
      {centerSub && (
        <text x={cx} y={cy + 14} textAnchor="middle" className="loop-ring-sub" fill="var(--text-tertiary)">
          {centerSub}
        </text>
      )}
    </svg>
  );
}
