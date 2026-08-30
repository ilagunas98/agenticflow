# Pre-loop remote sync for `code/`

**Date:** 2026-08-29
**Status:** Implemented 2026-08-30 (`git/remoteReconcile.ts`, `orchestrator/preLoopSync.ts`, `test/preLoopSync.integration.test.ts`)

## Problem

A project's `code/` tree is **push-only**. `orchestrator/remoteSync.ts`'s
`triggerRemotePush` sends `code/` up to the project's remote at loop close, but
nothing in the running app ever brings `code/` *down* from that remote. The only
thing that moves it forward is `npm run seed:self`, run by hand.

`orchestrator/mirrorSync.ts` reconciles the *other* repo — the checkout the
server runs from — in both directions, fast-forward only. So the two repos that
share a remote have asymmetric sync: one is kept level automatically, the other
can only ever fall behind.

The consequence is not a race, it is a one-way ratchet. The moment a human
commits and pushes from the server's own checkout, `code/` is permanently
behind, and its next auto-push is guaranteed to fail `non-fast-forward`. The
failure surfaces only *after* a full loop has been planned, designed,
implemented and paid for.

### The observed instance

`agenticflow-dev`, `project.json` → `remote.lastPush`, 2026-08-29T17:02:13Z:

```
! HEAD:refs/heads/master [rejected] (fetch first)
hint: Updates were rejected because the remote contains work that you do not have locally.
```

- Common ancestor: `8816499`, the last commit `code/` fast-forwarded onto (Aug 28 21:24).
- The server's checkout then gained 22 commits on `master` and published them; `origin/master` moved to `9cb1893`.
- `code/` meanwhile committed `281e756` (agent team for loop 2) and `695b92a` (loop-count-based artifact retention) on the old base.
- At loop close the auto-push tried to fast-forward `origin/master` from `695b92a`. Git refused, correctly.

`syncMirror` could not clear it either: it is fast-forward-only and reports
divergence rather than resolving it, by design.

## Goal

Prevent the ratchet. Reconcile `code/` with its remote at the one moment it is
provably safe to move — loop start — and refuse to start a loop that would
build on a base it cannot publish from.

### Non-goals

- **Automatic conflict resolution.** Nothing here merges, rebases or force-pushes.
  Genuine divergence is reported and left to a human, exactly as `syncMirror` does.
- **A reconcile UI.** Considered and declined; unwedging a diverged copy stays a
  terminal job.
- **Fixing the failure at push time.** See "Rejected alternatives".
- **Closing the window entirely.** A human pushing from the server's checkout
  *during* a loop still diverges. Nothing can move `code/` while a stage owns it.

## Design

### Component: `git/remoteReconcile.ts` (new)

A policy-free primitive holding the fetch/compare/fast-forward/push logic that
currently lives inside `syncMirror`. It exposes the three steps separately, plus
a convenience that composes them, because the two callers need to interleave
their own policy *between* the compare and the write:

```ts
export interface RemoteComparison {
  head: string;
  remoteHead?: string;   // absent when the branch does not exist on the remote yet
  ahead: number;
  behind: number;
}

export async function fetchAndCompare(
  repoPath: string, target: RemoteTarget,
): Promise<RemoteComparison>;                       // no writes to the work tree

export async function fastForwardTo(
  repoPath: string, target: RemoteTarget,
): Promise<string>;                                 // returns the new head

export async function pushCurrent(
  repoPath: string, target: RemoteTarget,
): Promise<void>;

export type ReconcileOutcome =
  | { state: 'equal';    head: string }
  | { state: 'pulled';   head: string; commits: number }
  | { state: 'pushed';   head: string; commits: number }
  | { state: 'diverged'; head: string; ahead: number; behind: number };

export async function reconcileWithRemote(
  repoPath: string, target: RemoteTarget,
): Promise<ReconcileOutcome>;                       // fetchAndCompare + the obvious action
```

`fetchAndCompare` fetches `+refs/heads/<branch>:refs/remotes/<remote>/<branch>`
via `runRemoteGit`, so the credentialed URL is built in memory, is never written
to `.git/config`, and the call is wall-clock bounded and non-interactive like
every other remote call in the codebase. It resolves local `HEAD` and the
tracking ref, and counts both directions with `rev-list --count`. A tracking ref
that does not resolve means the branch does not exist on the remote yet: it
reports `remoteHead: undefined`, `behind: 0`, `ahead: 1`, since publishing is
the whole point.

`reconcileWithRemote` composes them: equal → `equal`; behind only →
`fastForwardTo` → `pulled`; ahead only → `pushCurrent` → `pushed`; both →
`diverged`, performing no write of any kind.

The module makes **no policy decisions**. It does not check whether the tree is
clean, does not decide whether divergence is fatal, and adds no error types — it
throws only what `remoteClient` already throws (`RemoteError`, message already
scrubbed).

### Component: `orchestrator/mirrorSync.ts` (refactored)

Keeps all three of its documented rules and its public surface. It becomes a
policy wrapper around the primitive:

- Dirty tree → skip **before fetching**, so `git status` in the operator's
  terminal stays quiet. (Rule 2, unchanged.)
- Resolves its `RemoteTarget` from the repo's own git config, as today.
- Maps `ReconcileOutcome` onto the existing `MirrorSyncResult` shape so the
  `mirror_sync` SSE event payload is unchanged.
- Never commits, never throws into its caller. (Rules 2 and 3, unchanged.)

`test/mirrorSync.integration.test.ts` must pass **unmodified**. That is the
regression check on the extraction.

### Component: `orchestrator/errors.ts` (new)

`PreLoopSyncError` must extend `LoopLifecycleError`, but `LoopLifecycleError`
lives in `loopLifecycle.ts`, which will import `preLoopSync.ts` — a cycle, and
one that breaks at module-evaluation time rather than lazily, because a class
`extends` clause is evaluated on import.

So `LoopLifecycleError` moves to a new dependency-free `orchestrator/errors.ts`
alongside `PreLoopSyncError`, and `loopLifecycle.ts` re-exports
`LoopLifecycleError` so every existing import site — including
`api/routes/pipeline.ts` — keeps working untouched.

### Component: `orchestrator/preLoopSync.ts` (new)

```ts
export class PreLoopSyncError extends LoopLifecycleError {   // statusCode 409
  readonly kind: 'diverged' | 'dirty-behind' | 'unreachable' | 'auth' | 'timeout' | 'unknown';
}

export async function ensureCodeLevelWithRemote(projectId: string): Promise<void>;
```

It composes the primitive rather than calling `reconcileWithRemote`, because its
dirty rule has to sit between the compare and the write:

1. No `remote` block on the project → return immediately, no network call.
2. `fetchAndCompare(codeDir(projectId), target)`.
3. `ahead > 0 && behind > 0` → throw `PreLoopSyncError('diverged')`.
4. `behind > 0` → check `isCleanReadOnly` **now**; dirty → throw
   `PreLoopSyncError('dirty-behind')`; clean → `fastForwardTo`.
5. `ahead > 0` → `pushCurrent`.
6. Otherwise (equal) → return.
7. Any `RemoteError` from the above → rethrow as `PreLoopSyncError` carrying its
   `kind`.

Cleanliness is read with `isCleanReadOnly` (`--no-optional-locks`), never plain
`isClean`, so the check cannot take `index.lock` and collide with a foreground
write.

**Dirty only blocks when a fast-forward is actually required** — step 4 is the
only place it is consulted. If `code/` is equal or ahead, uncommitted work is
harmless, since `commitWorkingTree` picks it up at loop close.

### Integration point

`orchestrator/loopLifecycle.ts`'s `startLoop`, immediately after the existing
`canStartLoop` gate and **before** the ideation entry is fetched or created:

```ts
const gate = await canStartLoop(projectId);
if (!gate.ok) throw new LoopLifecycleError(gate.reason);

await ensureCodeLevelWithRemote(projectId);   // <-- new

let entry: IdeationEntry;
```

That placement is load-bearing. `POST /:id/loops` both promotes an existing
ideation entry and creates one inline from a title + body; a block after that
point would leave a half-created idea behind. At the chosen point nothing has
been mutated, so throwing is a clean no-op: the entry stays `pending`,
`state.json` is untouched, no loop directory exists, no history is appended.

Placing it in `startLoop` rather than in the route also means the ideation
promote path cannot bypass it. `startLoop` is the single choke point: it has
exactly one caller in the codebase today, `POST /:id/loops` in
`api/routes/pipeline.ts`, and `scheduleAutoAdvance` starts *stages*, never
loops.

## Outcome table

| `code/` vs its remote | Result |
|---|---|
| no `remote` block on the project | skip entirely, no network call |
| equal | start loop |
| behind, tree clean | fast-forward, start loop |
| behind, tree dirty | **block** (`dirty-behind`) |
| ahead | push, then start loop |
| ahead, push fails | **block** |
| diverged | **block** (`diverged`) |
| fetch fails: unreachable / auth / timeout | **block** |

"Ahead" is deliberately not a blocking state: it is not a divergence, a plain
fast-forward push resolves it completely, and treating it as fatal would fire on
the benign case where the previous loop's close-of-loop push merely timed out.
Reconciling it here also self-heals that case.

## Error handling

`PreLoopSyncError` extends `LoopLifecycleError` with `statusCode: 409`, and
`handlePipelineError` already branches on `err instanceof LoopLifecycleError`,
so a subclass flows through it with **no route changes** — provided the error
move above keeps that class identity intact, which is why `loopLifecycle.ts`
re-exports it rather than defining a second one.

Messages carry concrete facts — branch, ahead/behind counts, short shas —
because with no override available the message *is* the remedy. For the observed
instance:

```
code/ has diverged from origin/master (2 ahead, 22 behind) and cannot be
fast-forwarded. Reconcile it by hand, or detach the remote.
```

Every message passes through `scrubSecrets` before leaving the process, like
every other string on a remote-touching path.

Frontend: `pages/SubmitFeaturePage.tsx` and `pages/IdeationPage.tsx` render the
409 body rather than a generic failure; `components/RemotePanel.tsx` is the
natural place to link the longer explanation from.

## Testing

`test/preLoopSync.integration.test.ts` — offline, against local bare repos,
following the fixture pattern in `test/gitRemote.test.ts` and
`test/mirrorSync.integration.test.ts`, with its own project id under
`test/.tmp-data`:

- no remote attached → no network call, loop starts
- equal → loop starts
- behind + clean → `code/` fast-forwards, loop starts
- behind + dirty → 409 `dirty-behind`
- ahead → bare repo's head moves, loop starts
- diverged → 409 `diverged`, and **the ideation entry is still `pending`, with no
  new history entry and no loop directory**
- unreachable remote → 409 `unreachable`

The divergence case's assertion about untouched pipeline state is the invariant
most likely to rot under later edits to `startLoop`; it is the reason that case
asserts more than its status code.

`test/mirrorSync.integration.test.ts` passing unmodified is a required part of
this work, not an incidental one.

## Configuration

None. No kill switch and no per-call override: an explicit decision, on the
grounds that a check which can be waived is a check that will be waived at
exactly the wrong moment. The check inherits `GIT_PUSH_TIMEOUT_MS` from
`runRemoteGit`.

## Rejected alternatives

**Reconcile at push time instead — pull-then-push inside `triggerRemotePush`.**
Wrong moment. At loop close `code/` always carries fresh commits, so "behind"
can only be resolved by a merge or rebase — the automatic history rewrite this
codebase deliberately refuses. And `triggerRemotePush` is fire-and-forget, so it
cannot block anything: by the time it discovers the problem, the loop's spend
has already happened. It addresses the symptom at the one point where the root
cause cannot be fixed.

**A standalone `preLoopSync` that reimplements the logic.** Zero risk to
`mirrorSync.ts`, and the two policies stay independently tunable. Rejected
because it makes two copies of the most delicate git reasoning in the codebase,
and the failure being fixed here is exactly the kind that drift between two
copies reintroduces.

**Detect-and-offer-one-click-reconcile instead of preventing.** Declined in
favour of prevention; leaves the wasted loop spend in place.

## Accepted trades

- Loop start now makes a bounded network call. It is slower, and it can fail.
- With a remote attached and no connectivity, a project **cannot start a loop**.
  The only in-app escape is `DELETE /:id/remote`.
- The divergence window narrows to "a human pushed from the server's checkout
  *during* a loop". It does not close.

## Documentation

- CLAUDE.md: describe `remoteReconcile` in the per-project git remote section,
  and note that loop start is now a sync point.
- CLAUDE.md: rewrite the existing trap ending "the dev copy's next auto-push
  fails `non-fast-forward` and stays wedged until a human reconciles" — the
  wedge now surfaces at loop start, before the spend, instead of after it.

## Out of scope: the current wedge

This design prevents recurrence; it does not repair the existing divergence in
`agenticflow-dev`. That is a one-off manual reconciliation: rebase `281e756`
and `695b92a` onto `origin/master`, or discard them if superseded.
