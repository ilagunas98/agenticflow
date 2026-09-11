/**
 * A hand-driven stand-in for `src/api/useProjectEvents.ts`.
 *
 * WHY MOCK THE MODULE RATHER THAN THE TRANSPORT: the real hook constructs an
 * `EventSource`, which jsdom does not implement. Polyfilling an SSE client
 * would mean testing a fake protocol stack against a fake server and calling
 * the result an integration test. Instead the whole module is replaced and the
 * event list is driven from the test, so what gets exercised is the *consumer*
 * side — the page's banner wiring. See the header of
 * `test/IdeationPage.banner.test.tsx` for what that deliberately does NOT
 * cover.
 *
 * State is MODULE-SCOPED (one list, one listener set) because `vi.mock`'s
 * factory cannot close over a test file's variables — it is hoisted above the
 * imports. Module scope is therefore the only channel between test and hook,
 * which makes `resetEvents()` in `beforeEach` mandatory: leftover events from a
 * previous test are the classic failure mode here.
 */
import { useSyncExternalStore } from 'react';
import type { PipelineEvent } from '../../src/api/useProjectEvents';

/** The project id `pushEvent` stamps on events, and the id tests should mount at. */
export const MOCK_PROJECT_ID = 'proj-banner';

/** Fixed epoch so generated `ts` values are deterministic across runs. */
const TS_BASE_MS = Date.parse('2026-09-11T12:00:00.000Z');

let events: PipelineEvent[] = [];
let seq = 0;
const listeners = new Set<() => void>();

/**
 * `useSyncExternalStore` rather than `useState` + an effect: a `setState` call
 * inside an effect is what oxlint's `react(set-state-in-effect)` warns about,
 * and this workspace tracks a fixed lint baseline of 5 warnings. It is also
 * simply the right primitive — a module-scoped list IS an external store, and
 * subscribing through it means an event pushed between render and commit can't
 * be missed the way an effect-registered listener would miss it.
 *
 * `getSnapshot` is referentially stable between pushes because `pushEvent`
 * replaces the array rather than mutating it.
 */
function subscribe(onStoreChange: () => void): () => void {
  listeners.add(onStoreChange);
  return () => {
    listeners.delete(onStoreChange);
  };
}

function getSnapshot(): PipelineEvent[] {
  return events;
}

/**
 * Same return shape as the real hook — `{ events, connected, deleted }`. All
 * three are returned even though `IdeationPage` currently destructures only
 * `events`, so a page that starts reading `connected`/`deleted` doesn't get
 * `undefined` from the mock and silently change behaviour.
 *
 * `_projectId` is accepted and ignored: the real hook's first parameter, kept
 * so the signatures line up for a reader.
 */
export function useProjectEventsMock(_projectId?: string): {
  events: PipelineEvent[];
  connected: boolean;
  deleted: boolean;
} {
  const snapshot = useSyncExternalStore(subscribe, getSnapshot);
  return { events: snapshot, connected: true, deleted: false };
}

/**
 * Appends one event and re-renders every subscribed hook. Call inside `act()`.
 *
 * `projectId` and `ts` are filled in for you, and each `ts` is strictly later
 * than the last. That matters: `useScanProgress`'s `lastEventTs` ref guard
 * skips an event whose `ts` equals the one it already consumed, so two
 * same-typed events sharing a timestamp would look like one to the page.
 */
export function pushEvent(partial: {
  type: PipelineEvent['type'];
  data?: unknown;
  projectId?: string;
  loopId?: string;
  stage?: string;
  ts?: string;
}): PipelineEvent {
  seq += 1;
  const event: PipelineEvent = {
    type: partial.type,
    projectId: partial.projectId ?? MOCK_PROJECT_ID,
    ts: partial.ts ?? new Date(TS_BASE_MS + seq * 1000).toISOString(),
    ...(partial.data === undefined ? {} : { data: partial.data }),
    ...(partial.loopId === undefined ? {} : { loopId: partial.loopId }),
    ...(partial.stage === undefined ? {} : { stage: partial.stage }),
  };
  events = [...events, event];
  // Copy first: a listener that unsubscribes during dispatch must not mutate
  // the set being walked.
  for (const listener of [...listeners]) listener();
  return event;
}

/**
 * Empties the list and rewinds the `ts` counter. Deliberately does NOT notify
 * listeners — it is meant for `beforeEach`, where the previous test's tree has
 * already been unmounted by `render.tsx`'s `afterEach(cleanup)`, and calling a
 * stale listener would `setState` on an unmounted component.
 */
export function resetEvents(): void {
  events = [];
  seq = 0;
}
