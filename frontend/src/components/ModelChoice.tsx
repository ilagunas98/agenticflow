import { Link } from 'react-router-dom';
import {
  LOOP_MODEL_ALIASES,
  isModelInCatalog,
  type LoopModelAlias,
  type ModelCatalog,
} from '../api/client';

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

const UNAVAILABLE_HINT = 'Not available on this account';

/**
 * `inherit` means "don't pass a model at all", so it is never matched against
 * the catalog — there is no alias to look up, and disabling it would leave a
 * picker with no safe option on an account whose catalog omits all three named
 * aliases.
 */
function isAliasSelectable(alias: LoopModelAlias, catalog?: ModelCatalog): boolean {
  if (alias === 'inherit') return true;
  return isModelInCatalog(alias, catalog);
}

/**
 * A per-loop model picker — fixed for the whole loop at start time, with no
 * later "change it" control (unlike Autonomous Mode's off-switch). Structured
 * like ScheduleChoice (radio-pill list + a hint line under the picked option +
 * a "Learn more →" link), but not built on top of it: a schedule's `at` mode
 * needs an extra date input this choice never does, so this is a separate,
 * simpler component rather than a variant/wrapper.
 *
 * `catalog` is optional and the component **fails open** on it: it greys out an
 * alias only when the catalog is `available` and genuinely doesn't list it.
 * With no catalog, an unavailable one (probe off, API-key auth, a failed
 * fetch), or an empty one, all four options render enabled exactly as they did
 * before the catalog existed — a picker that a silent probe can render unusable
 * would be worse than no catalog at all. The backend enforces the real refusal
 * (a 409 before any spend); this is only a hint ahead of it.
 */
export function ModelChoice({
  label,
  value,
  onChange,
  disabled,
  catalog,
}: {
  label: string;
  value: LoopModelAlias;
  onChange: (value: LoopModelAlias) => void;
  disabled?: boolean;
  /** Account model catalog from `GET /api/app/models`, when it has loaded. */
  catalog?: ModelCatalog;
}) {
  const selectedUnavailable = !isAliasSelectable(value, catalog);

  return (
    <div className="field" style={{ marginBottom: 'var(--space-3)' }}>
      <span className="field-label">{label}</span>
      <div className="stack" style={{ gap: 4 }}>
        {LOOP_MODEL_ALIASES.map((alias) => {
          const selectable = isAliasSelectable(alias, catalog);
          return (
            <label
              key={alias}
              className="checkbox-pill"
              style={{ alignSelf: 'flex-start', opacity: selectable ? undefined : 0.55 }}
              title={selectable ? undefined : UNAVAILABLE_HINT}
            >
              <input
                type="radio"
                name="model-choice"
                checked={value === alias}
                onChange={() => onChange(alias)}
                disabled={disabled || !selectable}
              />
              {MODEL_LABELS[alias]}
              {!selectable && (
                <span className="field-hint" style={{ marginLeft: 6 }}>
                  {UNAVAILABLE_HINT}
                </span>
              )}
            </label>
          );
        })}
      </div>
      <p className="field-hint" style={{ margin: '6px 0 0' }}>
        {selectedUnavailable ? `${UNAVAILABLE_HINT}. ` : ''}
        {MODEL_HINTS[value]}{' '}
        <Link to="/help#model-selection" className="help-link">
          Learn more →
        </Link>
      </p>
    </div>
  );
}
