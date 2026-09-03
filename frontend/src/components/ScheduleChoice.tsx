import type { ScheduleTrigger } from '../api/client';

export type ScheduleMode = 'now' | 'next_5h_reset' | 'next_weekly_reset' | 'at';

export const SCHEDULE_MODES: Array<{ mode: ScheduleMode; label: string }> = [
  { mode: 'now', label: 'Now' },
  { mode: 'next_5h_reset', label: 'At the next 5-hour usage reset' },
  { mode: 'next_weekly_reset', label: 'At the next weekly usage reset' },
  { mode: 'at', label: 'At a specific time' },
];

/**
 * The picker's state as the API's `ScheduleTrigger`, or `undefined` for "Now" —
 * which is what makes the caller take its immediate-start branch instead of
 * creating a scheduled task.
 */
export function toScheduleTrigger(mode: ScheduleMode, runAtLocal: string): ScheduleTrigger | undefined {
  if (mode === 'now') return undefined;
  if (mode !== 'at') return { type: mode };
  const ms = Date.parse(runAtLocal);
  return Number.isNaN(ms) ? undefined : { type: 'at', runAt: new Date(ms).toISOString() };
}

/**
 * `at` needs a real, future timestamp before we let the decision through.
 * The server enforces this too (`scheduleTriggerInputSchema` refuses an
 * unparseable or already-past `runAt` with a 400), so this is no longer the
 * only guard — it stays because disabling the button is a better answer than
 * a round-trip that comes back rejected with the decision unapplied.
 */
export function scheduleIsReady(mode: ScheduleMode, runAtLocal: string): boolean {
  if (mode !== 'at') return true;
  const ms = Date.parse(runAtLocal);
  return !Number.isNaN(ms) && ms > Date.now();
}

export function describeStart(mode: ScheduleMode, runAtLocal: string): string {
  switch (mode) {
    case 'next_5h_reset':
      return 'at the next 5-hour usage reset';
    case 'next_weekly_reset':
      return 'at the next weekly usage reset';
    case 'at': {
      const ms = Date.parse(runAtLocal);
      return Number.isNaN(ms) ? 'at the time you pick' : `at ${new Date(ms).toLocaleString()}`;
    }
    default:
      return 'immediately';
  }
}

/**
 * One selector shared by every caller that can defer a stage's start —
 * originally private to ReviewPage's approve/reject decision, now also used
 * by SubmitFeaturePage's "Build it now". `label` is required rather than
 * defaulted because the two callers describe genuinely different things
 * (a review decision vs. starting Planning), and a default here would just
 * be the wrong copy for one of them.
 */
export function ScheduleChoice({
  label,
  mode,
  runAtLocal,
  onMode,
  onRunAt,
  disabled,
}: {
  label: string;
  mode: ScheduleMode;
  runAtLocal: string;
  onMode: (mode: ScheduleMode) => void;
  onRunAt: (value: string) => void;
  disabled?: boolean;
}) {
  return (
    <div className="field" style={{ marginBottom: 'var(--space-3)' }}>
      <span className="field-label">{label}</span>
      <div className="stack" style={{ gap: 4 }}>
        {SCHEDULE_MODES.map(({ mode: m, label: modeLabel }) => (
          <label key={m} className="checkbox-pill" style={{ alignSelf: 'flex-start' }}>
            <input
              type="radio"
              name="schedule-mode"
              checked={mode === m}
              onChange={() => onMode(m)}
              disabled={disabled}
            />
            {modeLabel}
          </label>
        ))}
      </div>
      {mode === 'at' && (
        <input
          type="datetime-local"
          value={runAtLocal}
          onChange={(e) => onRunAt(e.target.value)}
          disabled={disabled}
          style={{ marginTop: 6, maxWidth: 260 }}
        />
      )}
    </div>
  );
}
