/**
 * Unit tests for `useScanProgress` — the completion state machine behind
 * IdeationPage's Bug Hunt and suggestion-scan banners.
 *
 * `globals: false` in vitest.config.ts, so every helper is imported from
 * 'vitest' explicitly, exactly like backend/test/*. Rendering primitives come
 * from ./support/render, the only module that names @testing-library/react.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from './support/render';
import type { PipelineEvent } from '../src/api/useProjectEvents';
import { SCAN_FALLBACK_MS, useScanProgress } from '../src/lib/useScanProgress';

/** Matches the `bug_hunt_ready` payload documented on PipelineEventType. */
interface BugHuntData {
  ok: boolean;
  count: number;
  headSha?: string;
}

const PROJECT_ID = 'proj-scan';

function event(type: PipelineEvent['type'], ts: string, data?: unknown): PipelineEvent {
  return { type, projectId: PROJECT_ID, ts, ...(data === undefined ? {} : { data }) };
}

interface HookProps {
  events: PipelineEvent[];
  onExpiry: () => void;
}

/** Drives one hook instance; `rerender` feeds it a new `events` array. */
function mountHook(initial: HookProps) {
  return renderHook(
    (props: HookProps) => useScanProgress<BugHuntData>(props.events, 'bug_hunt_ready', props.onExpiry),
    { initialProps: initial },
  );
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  // A leaked fake-timer install poisons every sibling test file.
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('useScanProgress', () => {
  it('starts idle: not running, no outcome, no expiry', () => {
    const onExpiry = vi.fn();
    const { result } = mountHook({ events: [], onExpiry });

    expect(result.current.running).toBe(false);
    expect(result.current.outcome).toBeUndefined();
    expect(onExpiry).not.toHaveBeenCalled();
  });

  it('start() arms the banner', () => {
    const onExpiry = vi.fn();
    const { result } = mountHook({ events: [], onExpiry });

    act(() => result.current.start());

    expect(result.current.running).toBe(true);
    expect(result.current.outcome).toBeUndefined();
    expect(onExpiry).not.toHaveBeenCalled();
  });

  it('leaves an armed scan alone when unrelated events arrive', () => {
    const onExpiry = vi.fn();
    const { result, rerender } = mountHook({ events: [], onExpiry });

    act(() => result.current.start());

    // `events` is a new array on every SSE message, and text/tool_use churn
    // constantly while a stage runs — none of it concerns this banner.
    rerender({
      events: [
        event('text', '2026-09-10T10:00:01.000Z', { text: 'thinking' }),
        event('tool_use', '2026-09-10T10:00:02.000Z', { name: 'Grep' }),
      ],
      onExpiry,
    });

    expect(result.current.running).toBe(true);
    expect(result.current.outcome).toBeUndefined();
    expect(onExpiry).not.toHaveBeenCalled();
  });

  it('clears the banner on a matching *_ready event AND cancels the backstop', () => {
    const onExpiry = vi.fn();
    const { result, rerender } = mountHook({ events: [], onExpiry });

    act(() => result.current.start());
    expect(result.current.running).toBe(true);

    const data: BugHuntData = { ok: true, count: 3, headSha: 'abc1234' };
    rerender({ events: [event('bug_hunt_ready', '2026-09-10T10:05:00.000Z', data)], onExpiry });

    expect(result.current.running).toBe(false);
    expect(result.current.outcome).toEqual(data);

    // The point of the case: consuming the event must also have cancelled the
    // pending backstop. Without the clearFallback() in the event effect this
    // fires and calls the expiry callback for a run that already reported in.
    act(() => {
      vi.advanceTimersByTime(SCAN_FALLBACK_MS + 1);
    });

    expect(onExpiry).not.toHaveBeenCalled();
    expect(result.current.running).toBe(false);
    expect(result.current.outcome).toEqual(data);
  });

  it('fires the backstop exactly once when no event ever arrives', () => {
    const onExpiry = vi.fn();
    const { result } = mountHook({ events: [], onExpiry });

    act(() => result.current.start());

    act(() => {
      vi.advanceTimersByTime(SCAN_FALLBACK_MS - 1);
    });
    expect(onExpiry).not.toHaveBeenCalled();
    expect(result.current.running).toBe(true);

    act(() => {
      vi.advanceTimersByTime(2);
    });
    expect(onExpiry).toHaveBeenCalledTimes(1);
    expect(result.current.running).toBe(false);

    // And it must not repeat.
    act(() => {
      vi.advanceTimersByTime(SCAN_FALLBACK_MS * 2);
    });
    expect(onExpiry).toHaveBeenCalledTimes(1);
  });

  it('does not re-consume an already-consumed event when a new scan is armed', () => {
    const onExpiry = vi.fn();
    const readyTs = '2026-09-10T10:05:00.000Z';
    const ready = event('bug_hunt_ready', readyTs, { ok: true, count: 1 });
    const { result, rerender } = mountHook({ events: [], onExpiry });

    act(() => result.current.start());
    rerender({ events: [ready], onExpiry });
    expect(result.current.running).toBe(false);

    // Second hunt, while the first hunt's event is STILL in the buffer.
    act(() => result.current.start());
    expect(result.current.running).toBe(true);

    // A new array instance carrying the same consumed event plus fresh churn.
    // The `lastEventTs` guard is what stops the stale event from tearing down
    // the banner that was just armed.
    rerender({ events: [ready, event('text', '2026-09-10T10:06:00.000Z', { text: 'scanning' })], onExpiry });

    expect(result.current.running).toBe(true);
    expect(onExpiry).not.toHaveBeenCalled();
  });

  it('abandon() drops to idle and disarms the backstop', () => {
    const onExpiry = vi.fn();
    const { result } = mountHook({ events: [], onExpiry });

    act(() => result.current.start());
    act(() => result.current.abandon());

    expect(result.current.running).toBe(false);

    act(() => {
      vi.advanceTimersByTime(SCAN_FALLBACK_MS + 1);
    });
    expect(onExpiry).not.toHaveBeenCalled();
    expect(result.current.running).toBe(false);
  });

  it('clears a pending backstop on unmount', () => {
    const onExpiry = vi.fn();
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { result, unmount } = mountHook({ events: [], onExpiry });

    act(() => result.current.start());
    unmount();

    act(() => {
      vi.advanceTimersByTime(SCAN_FALLBACK_MS + 1);
    });

    expect(onExpiry).not.toHaveBeenCalled();
    // A timer that outlived the page would setState on an unmounted tree; React
    // reports that (and any missing-act) through console.error.
    expect(consoleError).not.toHaveBeenCalled();
  });

  it('keeps two instances on different event types independent', () => {
    const onHuntExpiry = vi.fn();
    const onSuggestionsExpiry = vi.fn();

    const { result, rerender } = renderHook(
      (props: { events: PipelineEvent[] }) => ({
        hunt: useScanProgress<BugHuntData>(props.events, 'bug_hunt_ready', onHuntExpiry),
        suggestions: useScanProgress<BugHuntData>(props.events, 'suggestions_ready', onSuggestionsExpiry),
      }),
      { initialProps: { events: [] as PipelineEvent[] } },
    );

    act(() => {
      result.current.hunt.start();
      result.current.suggestions.start();
    });
    expect(result.current.hunt.running).toBe(true);
    expect(result.current.suggestions.running).toBe(true);

    const huntData: BugHuntData = { ok: true, count: 2 };
    rerender({ events: [event('bug_hunt_ready', '2026-09-10T10:07:00.000Z', huntData)] });

    expect(result.current.hunt.running).toBe(false);
    expect(result.current.hunt.outcome).toEqual(huntData);
    // The suggestion scan heard nothing of its own — its banner stays up.
    expect(result.current.suggestions.running).toBe(true);
    expect(result.current.suggestions.outcome).toBeUndefined();

    // ...and its own backstop is still armed, while the hunt's is not.
    act(() => {
      vi.advanceTimersByTime(SCAN_FALLBACK_MS + 1);
    });
    expect(onSuggestionsExpiry).toHaveBeenCalledTimes(1);
    expect(onHuntExpiry).not.toHaveBeenCalled();
  });
});
