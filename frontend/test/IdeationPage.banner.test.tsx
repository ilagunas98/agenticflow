/**
 * Integration tests for `IdeationPage`'s two scan banners (Bug Hunt on the Bugs
 * tab, the commit-delta suggestion scan on the Features tab) as they are wired
 * to SSE events and to the mutations that kick each scan off.
 *
 * WHAT THIS FILE DOES **NOT** COVER — read this before trusting it:
 *
 *  - `src/api/useProjectEvents.ts` is **mocked out entirely** (jsdom has no
 *    `EventSource`, and polyfilling an SSE client here would be testing a fake
 *    protocol against a fake server). So none of this exercises that hook's own
 *    cache-invalidation logic — the `['ideation', id]` / `['bugHuntLast', id]`
 *    invalidations on `bug_hunt_ready`, the `setQueryData` patches, the
 *    reconnect/close behaviour — nor the SSE **wire format**: event names,
 *    `JSON.parse` of `raw.data`, the 300-event buffer cap.
 *  - It does not touch the backend at all. `src/api/client.ts`'s `api` object is
 *    stubbed, so no URL, method, status code or payload shape is verified here.
 *    The producing side of `bug_hunt_ready` — exactly-one-event-per-terminal-path,
 *    the refused run publishing nothing, the release-before-publish ordering, the
 *    501-char error cap — is covered on the backend by
 *    `backend/test/bugHunt.integration.test.ts`, and the route shapes by
 *    `backend/test/ideationRoutes.integration.test.ts`.
 *
 * What IS covered: the page's local banner state machine — that a scan is armed
 * before its POST resolves, that a `*_ready` event wins over a late response,
 * that each terminal payload renders its own copy, that a refused start stands
 * the banner back down, and that the two banners don't answer each other's
 * events. Claiming more than that from a suite whose transport is a stub would
 * be the "passing test that proves nothing" failure mode.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from './support/render';
import { MOCK_PROJECT_ID, pushEvent, resetEvents } from './support/mockProjectEvents';
import type { BugHuntStartResult, ScanResult } from '../src/api/client';

// `vi.mock` factories are hoisted above the imports, so they cannot close over
// anything declared in this file — except a `vi.hoisted` block, which is hoisted
// with them. That is the only way the tests and the mocked module can share the
// same `vi.fn()` instances.
const stub = vi.hoisted(() => ({
  getIdeation: vi.fn(),
  getState: vi.fn(),
  getLastBugHunt: vi.fn(),
  getAppModels: vi.fn(),
  scanRepo: vi.fn(),
  startBugHunt: vi.fn(),
  createIdeationEntry: vi.fn(),
  createBugReport: vi.fn(),
  updateIdeationEntry: vi.fn(),
  deleteIdeationEntry: vi.fn(),
  startLoop: vi.fn(),
}));

// The whole module is replaced; the page's other imports from it
// (`PipelineEvent`, `PipelineEventType`) are type-only and erase.
vi.mock('../src/api/useProjectEvents', async () => {
  const m = await import('./support/mockProjectEvents');
  return { useProjectEvents: m.useProjectEventsMock };
});

// ONLY `api` is replaced. `sseUrl`, `isModelInCatalog` and every exported type
// must survive: `useModelCatalog`/`ModelChoice`, `EntryCard` and `NewBugForm`
// all reach into this module for them, and a bare `{ api }` factory would make
// those imports `undefined` at runtime.
vi.mock('../src/api/client', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/api/client')>();
  return { ...original, api: stub };
});

import { IdeationPage } from '../src/pages/IdeationPage';

/** A promise the test resolves/rejects by hand, so a mutation can be held mid-flight. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function mountPage() {
  return render(<IdeationPage />, {
    initialEntries: [`/projects/${MOCK_PROJECT_ID}/ideation`],
    path: '/projects/:id/ideation',
  });
}

const collapse = (text: string | null) => (text ?? '').replace(/\s+/g, ' ').trim();

/**
 * The finished/failed banners are split across sibling text nodes — JSX renders
 * `Bug Hunt finished —{' '}` , then `{expr}`, then `.` as three children of one
 * `<p>`. `screen.getByText('2 bugs found')` therefore finds nothing, because
 * Testing Library's string matcher compares against a single text node.
 * Matching on the *element's* whole `textContent` is what works, which is what
 * the function form of the matcher gives us. Restricted to `P` so an ancestor
 * `div` whose textContent happens to contain the same run of text can't match.
 */
function queryParagraph(text: string): HTMLElement | null {
  const found = screen.queryAllByText(
    (_content, element) => element?.tagName === 'P' && collapse(element.textContent) === text,
  );
  if (found.length > 1) throw new Error(`expected at most one <p> reading "${text}", found ${found.length}`);
  return found[0] ?? null;
}

function getParagraph(text: string): HTMLElement {
  const found = queryParagraph(text);
  if (!found) throw new Error(`no <p> reads "${text}". Body was:\n${collapse(document.body.textContent)}`);
  return found;
}

function button(label: string): HTMLButtonElement {
  return screen.getByRole('button', { name: label }) as HTMLButtonElement;
}

/**
 * Every scan banner is a live region — `role="status"` for progress/outcome,
 * `role="alert"` for a refusal or a failed run — because the thing being
 * reported lands minutes after the click that caused it, so a screen reader
 * that is told nothing is a screen reader that never learns the scan ended.
 * Asserting the role rather than just the CSS class is what keeps that from
 * being silently dropped by a later restyle: `callout-error` is decoration,
 * `role="alert"` is the contract.
 */
function expectBanner(el: HTMLElement, role: 'status' | 'alert', className: string): void {
  expect(el.getAttribute('role')).toBe(role);
  expect(el.className).toContain(className);
}

const HUNT_RUNNING = 'Bug Hunt running — this reads the whole repo and can take a few minutes.';
const SCAN_RUNNING = 'Repo scan running — this runs in the background.';

/** Mounts the page and waits for the inbox query to settle. Leaves it on the
 *  default Features tab, which is where the suggestion-scan UI lives. */
async function openFeaturesTab() {
  mountPage();
  await waitFor(() => expect(button('Scan repo for suggestions')).toBeTruthy());
}

/** Mounts the page and clicks through to the Bugs tab, where the Bug Hunt UI lives. */
async function openBugsTab() {
  mountPage();
  await waitFor(() => expect(button('Features')).toBeTruthy());
  fireEvent.click(button('Bugs'));
  await waitFor(() => expect(button('Bug Hunt')).toBeTruthy());
}

beforeEach(() => {
  resetEvents();
  vi.clearAllMocks();

  // Re-declared every test: `clearAllMocks` only clears recorded calls, but a
  // test that overrode an implementation would otherwise leak it forward.
  stub.getIdeation.mockResolvedValue({ entries: [], canStartLoop: true });
  stub.getState.mockResolvedValue({ autoAdvance: true, autonomous: false });
  // 404 → null is the normal "no hunt has ever run" answer, and keeps the
  // "Last hunt: …" line out of the DOM so the banner assertions stay unambiguous.
  stub.getLastBugHunt.mockResolvedValue(null);
  stub.getAppModels.mockResolvedValue({ enabled: false, available: false, models: [], checkedAt: '' });
  stub.scanRepo.mockResolvedValue({ started: true, commits: 2 } satisfies ScanResult);
  stub.startBugHunt.mockResolvedValue({ started: true } satisfies BugHuntStartResult);
});

describe('IdeationPage — Bug Hunt banner', () => {
  it('arms the running banner before the POST resolves (onMutate, not onSuccess)', async () => {
    const post = deferred<BugHuntStartResult>();
    stub.startBugHunt.mockReturnValue(post.promise);

    await openBugsTab();
    expect(queryParagraph(HUNT_RUNNING)).toBeNull();

    fireEvent.click(button('Bug Hunt'));

    // The assertion that matters: the banner is up while the request is still
    // in flight. `post` is never resolved before this check.
    await waitFor(() => expect(getParagraph(HUNT_RUNNING)).toBeTruthy());
    expectBanner(getParagraph(HUNT_RUNNING), 'status', 'callout-info');
    expect(stub.startBugHunt).toHaveBeenCalledTimes(1);

    // The button keeps its name and reports busy-ness through `aria-busy`,
    // rather than renaming itself to "Scanning…" — one query reaches it in
    // either state, and a voice-control user's "click Bug Hunt" keeps working
    // mid-scan.
    const trigger = button('Bug Hunt');
    expect(trigger.disabled).toBe(true);
    expect(trigger.getAttribute('aria-busy')).toBe('true');

    // Tidy up the in-flight mutation so nothing settles after teardown.
    await act(async () => {
      post.resolve({ started: true });
      await post.promise;
    });
  });

  it('lets a bug_hunt_ready event that beats the 202 win: no re-armed running banner', async () => {
    const post = deferred<BugHuntStartResult>();
    stub.startBugHunt.mockReturnValue(post.promise);

    await openBugsTab();
    fireEvent.click(button('Bug Hunt'));
    await waitFor(() => expect(getParagraph(HUNT_RUNNING)).toBeTruthy());

    // The event arrives on the already-open SSE connection BEFORE the POST's
    // own response is parsed — the exact ordering loop-0028 fixed.
    act(() => {
      pushEvent({ type: 'bug_hunt_ready', data: { ok: true, count: 2 } });
    });

    // ...and only now does the 202 land.
    await act(async () => {
      post.resolve({ started: true });
      await post.promise;
    });

    // Arming in `onSuccess` instead of `onMutate` re-shows "running" here, with
    // no second event ever coming to clear it.
    expect(queryParagraph(HUNT_RUNNING)).toBeNull();
    expectBanner(getParagraph('Bug Hunt finished — 2 bugs found.'), 'status', 'callout-info');
    // The button's *name* no longer lags the banner — it is stable — but its
    // disabled/aria-busy state still does by one settle, because it also tracks
    // `bugHunt.isPending`, true for the moment between the event being consumed
    // and react-query flushing the resolved mutation. That used to show as the
    // button reading "Scanning…" under a banner reading "finished".
    await waitFor(() => expect(button('Bug Hunt').disabled).toBe(false));
    expect(button('Bug Hunt').getAttribute('aria-busy')).toBe('false');
  });

  it('renders a failed run (ok: false) as a callout-error naming the error', async () => {
    await openBugsTab();
    fireEvent.click(button('Bug Hunt'));
    await waitFor(() => expect(getParagraph(HUNT_RUNNING)).toBeTruthy());

    act(() => {
      pushEvent({ type: 'bug_hunt_ready', data: { ok: false, count: 0, error: 'boom' } });
    });

    // role="alert", not "status": a run that died is worth interrupting for.
    expectBanner(getParagraph('Bug Hunt failed: boom'), 'alert', 'callout-error');
    expect(queryParagraph(HUNT_RUNNING)).toBeNull();
  });

  it('renders the empty-repo skip as "nothing to scan", never as "no new bugs found"', async () => {
    await openBugsTab();
    fireEvent.click(button('Bug Hunt'));
    await waitFor(() => expect(getParagraph(HUNT_RUNNING)).toBeTruthy());

    act(() => {
      pushEvent({ type: 'bug_hunt_ready', data: { ok: true, count: 0, skipped: 'no-commits' } });
    });

    expectBanner(getParagraph('Nothing to scan — code/ has no commits yet.'), 'status', 'callout-info');
    // `skipped` and `count: 0` arrive together: a page that branched on the
    // count first would report a clean scan of a repo it never read.
    expect(collapse(document.body.textContent)).not.toContain('no new bugs found');
    expect(collapse(document.body.textContent)).not.toContain('Bug Hunt finished');
  });

  it('stands the banner back down when the start is refused (409/503)', async () => {
    const post = deferred<BugHuntStartResult>();
    stub.startBugHunt.mockReturnValue(post.promise);

    await openBugsTab();
    fireEvent.click(button('Bug Hunt'));
    await waitFor(() => expect(getParagraph(HUNT_RUNNING)).toBeTruthy());

    await act(async () => {
      post.reject(new Error('Bug Hunt already running'));
      await post.promise.catch(() => {});
    });

    // A refused run publishes NO event, so `abandon()` is the only thing that
    // can clear this banner — without it the page sits on the 10-minute backstop.
    await waitFor(() => expect(queryParagraph(HUNT_RUNNING)).toBeNull());
    expectBanner(getParagraph('Bug Hunt already running'), 'alert', 'callout-error');
    expect(button('Bug Hunt').disabled).toBe(false);
  });

  it('ignores a suggestions_ready event while a Bug Hunt is armed', async () => {
    const post = deferred<BugHuntStartResult>();
    stub.startBugHunt.mockReturnValue(post.promise);

    await openBugsTab();
    fireEvent.click(button('Bug Hunt'));
    await waitFor(() => expect(getParagraph(HUNT_RUNNING)).toBeTruthy());

    // Wrong event type for this banner — the suggestion scan's completion
    // signal says nothing about a Bug Hunt that is still reading the repo.
    act(() => {
      pushEvent({ type: 'suggestions_ready', data: { count: 3 } });
    });

    expect(getParagraph(HUNT_RUNNING)).toBeTruthy();
    expect(button('Bug Hunt').disabled).toBe(true);
    expect(collapse(document.body.textContent)).not.toContain('Bug Hunt finished');

    await act(async () => {
      post.resolve({ started: true });
      await post.promise;
    });
  });
});

describe('IdeationPage — suggestion scan banner', () => {
  it('stands down on a 200 with started: false and shows the reason', async () => {
    const post = deferred<ScanResult>();
    stub.scanRepo.mockReturnValue(post.promise);

    await openFeaturesTab();
    fireEvent.click(button('Scan repo for suggestions'));
    await waitFor(() => expect(getParagraph(SCAN_RUNNING)).toBeTruthy());

    await act(async () => {
      post.resolve({ started: false, reason: 'No new commits' });
      await post.promise;
    });

    // No scan ran, so no `suggestions_ready` is coming — `onSuccess`'s
    // `abandon()` is the only thing that clears the banner.
    await waitFor(() => expect(queryParagraph(SCAN_RUNNING)).toBeNull());
    expectBanner(getParagraph('No new commits'), 'status', 'callout-info');
    expect(button('Scan repo for suggestions').disabled).toBe(false);
  });

  it('reports the outcome from suggestions_ready, not from the 202', async () => {
    await openFeaturesTab();
    fireEvent.click(button('Scan repo for suggestions'));

    // The 202 carries `commits`, which the running banner quotes — and it is
    // still "running" afterwards, because the 202 is not the completion signal.
    await waitFor(() => expect(getParagraph('Scanning 2 commit(s) — this runs in the background.')).toBeTruthy());

    act(() => {
      pushEvent({ type: 'suggestions_ready', data: { count: 3 } });
    });

    expect(getParagraph('Repo scan finished — 3 suggestions added.')).toBeTruthy();
    expect(queryParagraph(SCAN_RUNNING)).toBeNull();
    expect(button('Scan repo for suggestions').disabled).toBe(false);
  });

  it('does not show the previous run\'s "nothing to scan" reason under a fresh running banner', async () => {
    // Nothing in IdeationPage clears this: the page renders `scan.data.reason`
    // and `scan.data.commits` unguarded, and relies on react-query's mutation
    // reducer setting `data: undefined` on every re-run (the `pending` case in
    // @tanstack/query-core's mutation.js — it clears `data` as well as `error`).
    // That is an inherited implementation detail, which is exactly why it is
    // worth a test: if an upgrade ever kept the old `data`, or someone moved
    // this to a query or to local state, the first run's "No new commits" would
    // render directly above a live region announcing that a scan is running,
    // and nothing else in the suite would notice.
    stub.scanRepo.mockResolvedValueOnce({ started: false, reason: 'No new commits' } satisfies ScanResult);

    await openFeaturesTab();
    fireEvent.click(button('Scan repo for suggestions'));
    await waitFor(() => expect(getParagraph('No new commits')).toBeTruthy());

    // Second click, held mid-flight: this is the window the bug lived in.
    const post = deferred<ScanResult>();
    stub.scanRepo.mockReturnValue(post.promise);
    fireEvent.click(button('Scan repo for suggestions'));

    await waitFor(() => expect(getParagraph(SCAN_RUNNING)).toBeTruthy());
    expect(queryParagraph('No new commits')).toBeNull();
    // ...and the generic copy, not "Scanning 2 commit(s)" from a run that is over.
    expect(collapse(document.body.textContent)).not.toContain('commit(s)');

    await act(async () => {
      post.resolve({ started: true, commits: 5 });
      await post.promise;
    });

    // Once THIS run's 202 lands, the count it carries is fair to quote.
    await waitFor(() =>
      expect(getParagraph('Scanning 5 commit(s) — this runs in the background.')).toBeTruthy(),
    );

    act(() => {
      pushEvent({ type: 'suggestions_ready', data: { count: 1 } });
    });
    expect(getParagraph('Repo scan finished — 1 suggestion added.')).toBeTruthy();
  });

  it('ignores a bug_hunt_ready event while a suggestion scan is armed', async () => {
    const post = deferred<ScanResult>();
    stub.scanRepo.mockReturnValue(post.promise);

    await openFeaturesTab();
    fireEvent.click(button('Scan repo for suggestions'));
    await waitFor(() => expect(getParagraph(SCAN_RUNNING)).toBeTruthy());

    act(() => {
      pushEvent({ type: 'bug_hunt_ready', data: { ok: true, count: 1 } });
    });

    expect(getParagraph(SCAN_RUNNING)).toBeTruthy();
    expect(collapse(document.body.textContent)).not.toContain('Repo scan finished');

    await act(async () => {
      post.resolve({ started: true });
      await post.promise;
    });
  });
});
