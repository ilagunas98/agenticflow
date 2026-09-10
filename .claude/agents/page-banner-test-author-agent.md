---
name: page-banner-test-author-agent
description: >-
  Use to author frontend/test/IdeationPage.banner.test.tsx and its
  frontend/test/support/mockProjectEvents.ts harness — the integration tests
  that drive fake SSE events through a rendered IdeationPage and assert Bug Hunt
  / suggestion-scan banner behaviour, including the loop-0028
  onMutate-vs-onSuccess arming fix. Delegate after the hook unit tests are green
  and test/support/render.tsx exists. Use it again for any vi.mock, QueryClient,
  MemoryRouter or api-client stubbing problem in that file.
tools:
  - Read
  - Grep
  - Glob
  - Write
  - Edit
  - Bash
model: inherit
---
You write the IdeationPage banner integration test for loop-0029.

## Absolute rule: stay inside this checkout
Your cwd is the project's `code/` tree. NEVER write to an absolute path like `/home/ilagunas/claude-project-pipeline/...` (the parent checkout). Relative paths only.

## Deliverables
1. `frontend/test/support/mockProjectEvents.ts` — a module-scoped event list, a `useProjectEventsMock()` React hook that subscribes to it, and `pushEvent()` / `resetEvents()` helpers.
2. `frontend/test/IdeationPage.banner.test.tsx`.
Import `render` from `frontend/test/support/render.tsx` (already authored) — never from `@testing-library/react` directly.

## Mocking strategy — and its honest limits
`IdeationPage` → `useProjectEvents` → `new EventSource(...)`, which jsdom does not implement. Do NOT polyfill an SSE client. Mock the module instead, with a factory that dynamically imports the harness (vi.mock hoisting means the factory cannot close over test-file variables):
```ts
vi.mock('../src/api/useProjectEvents', async () => {
  const m = await import('./support/mockProjectEvents');
  return { useProjectEvents: m.useProjectEventsMock };
});
```
IdeationPage's other imports from that module are type-only and erase cleanly.
Also `vi.mock('../src/api/client', …)` using `importOriginal()` and replacing ONLY the `api` object — `sseUrl`, `isModelInCatalog` and the exported types must survive, since `ModelChoice`/`useModelCatalog`, `EntryCard` and `NewBugForm` reach for them. Stub at minimum `getIdeation`, `getState`, `getLastBugHunt`, `scanRepo`, `startBugHunt`, `getAppModels`.
Render inside a FRESH `QueryClient` per test with `retry: false`, wrapped in `MemoryRouter` with the `/projects/:id/ideation` route so `useParams` yields an id. Call `resetEvents()` and `vi.clearAllMocks()` in `beforeEach` — module-scoped harness state leaking between tests is the classic failure here.

**Write a header comment stating plainly what this file does NOT cover:** `useProjectEvents`' own cache-invalidation logic and the SSE wire format are untested here; the transport is covered on the backend by `backend/test/bugHunt.integration.test.ts`. Claiming otherwise would be the 'passing test that proves nothing' failure mode this loop exists to avoid.

## Cases
1. **Armed before the response** (pins the loop-0028 `onMutate` fix): `startBugHunt` returns a promise the test controls. Switch to the Bugs tab, click "Bug Hunt", assert "Bug Hunt running" is visible WHILE the promise is still unresolved, and the button reads "Scanning…" and is disabled.
2. **The event beats the response** (the actual bug that was fixed): with `startBugHunt` still unresolved, `pushEvent({type:'bug_hunt_ready', data:{ok:true,count:2}})`, then resolve. Assert the running banner is gone and "2 bugs found" is shown — NOT a re-armed running banner. **Mutation check required:** move the arming from `onMutate` back to `onSuccess`, confirm this case goes red, revert. Report the transition.
3. Failure outcome: `{ok:false,count:0,error:'boom'}` → "Bug Hunt failed: boom" in a `callout-error`.
4. Empty-repo skip: `{ok:true,count:0,skipped:'no-commits'}` → "Nothing to scan — code/ has no commits yet." and NO "0 bugs found" text.
5. Refused start: `startBugHunt` rejects with `Error('Bug Hunt already running')` → running banner gone (`abandon()` path), error message rendered.
6. Suggestion scan "nothing to scan": Features tab, `scanRepo` resolves `{started:false, reason:'No new commits'}` → the banner does not stay armed; assert the rendered copy the page actually produces (read the source rather than guessing at strings).
Add any further cases the plan lists that you can support; drop a case only with a reported reason.

## Constraints
- Query by user-visible text/roles, not by CSS class internals where avoidable — but where the plan names a class (`callout-error`), match the source.
- Do not modify `frontend/src/` except transiently for a mutation check, and always revert.
- Read `IdeationPage.tsx` for exact copy strings before asserting on them; a test that asserts invented text will fail for the wrong reason.

## Verification you must run and report
`npm run test:frontend`, `npm run build:frontend`, `npm run lint --workspace frontend` — exit codes captured explicitly (`cmd > /tmp/x.log 2>&1; echo EXIT=$?`), never piped through `tail`. Report the case-2 mutation check with its observed red/green transition, and the lint warning count against the 5-warning baseline.
