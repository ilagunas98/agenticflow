import { Link } from 'react-router-dom';
import { LOOP_MODEL_ALIASES, type LoopModelAlias } from '../api/client';

const MODEL_LABELS: Record<LoopModelAlias, string> = {
  inherit: 'Default',
  haiku: 'Haiku',
  sonnet: 'Sonnet',
  opus: 'Opus',
};

const MODEL_HINTS: Record<LoopModelAlias, string> = {
  inherit: "Whatever your Claude CLI session's own default model is.",
  haiku: 'Fastest and cheapest — good for small, well-scoped loops.',
  sonnet: 'Balanced speed, cost and capability — the right default for most loops.',
  opus: 'Most capable, and the most expensive — best saved for a loop that genuinely needs it.',
};

/**
 * A per-loop model picker — fixed for the whole loop at start time, with no
 * later "change it" control (unlike Autonomous Mode's off-switch). Structured
 * like ScheduleChoice (radio-pill list + a hint line under the picked option +
 * a "Learn more →" link), but not built on top of it: a schedule's `at` mode
 * needs an extra date input this choice never does, so this is a separate,
 * simpler component rather than a variant/wrapper.
 */
export function ModelChoice({
  label,
  value,
  onChange,
  disabled,
}: {
  label: string;
  value: LoopModelAlias;
  onChange: (value: LoopModelAlias) => void;
  disabled?: boolean;
}) {
  return (
    <div className="field" style={{ marginBottom: 'var(--space-3)' }}>
      <span className="field-label">{label}</span>
      <div className="stack" style={{ gap: 4 }}>
        {LOOP_MODEL_ALIASES.map((alias) => (
          <label key={alias} className="checkbox-pill" style={{ alignSelf: 'flex-start' }}>
            <input
              type="radio"
              name="model-choice"
              checked={value === alias}
              onChange={() => onChange(alias)}
              disabled={disabled}
            />
            {MODEL_LABELS[alias]}
          </label>
        ))}
      </div>
      <p className="field-hint" style={{ margin: '6px 0 0' }}>
        {MODEL_HINTS[value]}{' '}
        <Link to="/help#model-selection" className="help-link">
          Learn more →
        </Link>
      </p>
    </div>
  );
}
