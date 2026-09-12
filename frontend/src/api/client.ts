// Empty means "same origin as this page". In dev that's the Vite server, which
// proxies /api and /health through to the backend (see vite.config.ts); in a
// deployment it's whatever reverse proxy serves the built assets. Either way the
// browser talks to one host, so opening the GUI from another machine works.
// Set VITE_API_BASE_URL to point at a backend on a different origin.
const BASE_URL = import.meta.env.VITE_API_BASE_URL ?? '';
const AUTH_TOKEN = import.meta.env.VITE_API_AUTH_TOKEN as string | undefined;

/**
 * Shared by `request`/`requestRemote`/`requestUpdate`: merges headers
 * (`Content-Type`, an optional bearer token, then any caller-supplied headers
 * spread last so they can override) and defaults an empty JSON body for
 * methods that are allowed to carry one.
 *
 * This exists because Fastify 5's JSON body parser rejects a request whose
 * `Content-Type` is declared `application/json` but whose body is empty with
 * a 400 (`FST_ERR_CTP_EMPTY_JSON_BODY`) *before the route handler ever runs*
 * — regardless of whether that handler even reads `request.body`. All three
 * wrappers below unconditionally set that header, so any POST/PUT/DELETE/etc.
 * call that doesn't supply its own `body` used to 400 in a real browser (six
 * call sites in this file hit exactly this: `startBugHunt`, `scanRepo`,
 * `deleteIdeationEntry`, `adoptRemote`, `deleteRemote`,
 * `dismissRetrySuggestion`). `fetch` itself throws if a body is set on a
 * GET/HEAD request (an omitted `method` defaults to GET, matching the rest of
 * this file's `init?.method ?? 'GET'` convention), so those two are left
 * alone; every other method defaults to `'{}'` — but only when the caller
 * hasn't already supplied a `body`, which always wins.
 */
function buildFetchInit(init?: RequestInit): RequestInit {
  const method = (init?.method ?? 'GET').toUpperCase();
  const canHaveBody = method !== 'GET' && method !== 'HEAD';
  return {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(AUTH_TOKEN ? { Authorization: `Bearer ${AUTH_TOKEN}` } : {}),
      ...init?.headers,
    },
    body: init?.body ?? (canHaveBody ? '{}' : undefined),
  };
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE_URL}${path}`, buildFetchInit(init));
  if (!res.ok) {
    // Prefer the server's own sentence over a status-code blob. Several
    // refusals here are ones the operator has to act on rather than retry —
    // a pre-loop sync block (`code/` diverged from its remote) explains the
    // remedy in its message, and rendering the raw body would bury it.
    const text = await res.text();
    let parsed:
      | {
          error?: string;
          message?: string;
          breaches?: HighUsageBreach[];
          estimatedTokens?: number;
          estimatedStage?: string;
        }
      | undefined;
    try {
      parsed = JSON.parse(text) as {
        error?: string;
        message?: string;
        breaches?: HighUsageBreach[];
        estimatedTokens?: number;
        estimatedStage?: string;
      };
    } catch {
      // Not JSON — fall through to the raw text below.
    }
    const message = parsed?.message ?? parsed?.error;
    // A new, narrow precedent for this shared helper: the three usage-gated
    // routes (`POST /:id/loops`, `/:id/stage/start`, `/:id/stage/review`) send
    // this specific 409 body when plan usage is high. Every other caller of
    // `request()` never sees this shape, so this branch is additive — it does
    // not change behavior for any existing caller, and `PipelineApiError` is
    // still a plain `Error` so an untouched `catch (err) { ... (err as
    // Error).message }` keeps working exactly as before.
    if (res.status === 409 && parsed?.error === 'high_usage_warning' && Array.isArray(parsed.breaches)) {
      throw new PipelineApiError(message ?? 'Plan usage is too high right now.', parsed.breaches, {
        estimatedTokens: parsed.estimatedTokens,
        estimatedStage: parsed.estimatedStage,
      });
    }
    throw new Error(message ?? `${init?.method ?? 'GET'} ${path} failed: ${res.status} ${text}`);
  }
  const contentType = res.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) return res.json() as Promise<T>;
  return res.text() as unknown as Promise<T>;
}

/**
 * Thrown by `request()` for the 409 `{ error: 'high_usage_warning', message,
 * breaches }` body the three usage-gated routes can send (`POST /:id/loops`,
 * `/:id/stage/start`, `/:id/stage/review` — see `api/routes/pipeline.ts`'s
 * `checkHighUsage`). Unlike `RemoteApiError`/`UpdateApiError`, which each have
 * their own dedicated request wrapper, this rides on the shared `request()`
 * helper that many other callers use — so it stays a plain `Error` subclass
 * with a normal `.message`, and a caller that only does
 * `catch (err) { if (err instanceof Error) ... }` keeps working unchanged.
 * Callers that want the structured breach data narrow with
 * `instanceof PipelineApiError` to read `.breaches`.
 */
export class PipelineApiError extends Error {
  breaches: HighUsageBreach[];
  /** Rough token estimate for the stage the caller was about to start, when the server had one. */
  estimatedTokens?: number;
  /** The stage that estimate applies to — one of AGENT_DESIGN/IMPLEMENTATION/BUGFIX. */
  estimatedStage?: string;
  constructor(
    message: string,
    breaches: HighUsageBreach[],
    estimate?: { estimatedTokens?: number; estimatedStage?: string },
  ) {
    super(message);
    this.name = 'PipelineApiError';
    this.breaches = breaches;
    this.estimatedTokens = estimate?.estimatedTokens;
    this.estimatedStage = estimate?.estimatedStage;
  }
}

/** Carries the structured `kind` the remote endpoints attach to failure bodies
 * (e.g. `non-fast-forward`), so callers can branch on it — not just display text. */
export class RemoteApiError extends Error {
  kind?: string;
  constructor(message: string, kind?: string) {
    super(message);
    this.name = 'RemoteApiError';
    this.kind = kind;
  }
}

/**
 * Like `request`, but for the `/remote*` endpoints, which report failures as a
 * JSON body (`{ error, kind? }` or Fastify's `{ statusCode, error, message }`)
 * rather than plain text — surfaced here as `RemoteApiError.kind` so the GUI
 * can offer the (deliberately hard to reach) force-push affordance only after
 * a real `non-fast-forward` failure.
 */
async function requestRemote<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE_URL}${path}`, buildFetchInit(init));
  const contentType = res.headers.get('content-type') ?? '';
  const isJson = contentType.includes('application/json');
  if (!res.ok) {
    if (isJson) {
      const body = (await res.json()) as { error?: string; message?: string; kind?: string };
      throw new RemoteApiError(
        body.message ?? body.error ?? `${init?.method ?? 'GET'} ${path} failed: ${res.status}`,
        body.kind,
      );
    }
    throw new RemoteApiError(`${init?.method ?? 'GET'} ${path} failed: ${res.status} ${await res.text()}`);
  }
  if (res.status === 204) return undefined as unknown as T;
  if (isJson) return res.json() as Promise<T>;
  return res.text() as unknown as Promise<T>;
}

/**
 * `GET /:id/ideation/bug-hunt/last` — 404 means "no Bug Hunt has run yet",
 * a normal permanent state rather than a failure (same posture as `LoopIdea`'s
 * 404, per CLAUDE.md's ideation-map notes). There's no existing precedent in
 * this file for a single-object read that's 404-tolerant *inside* the client
 * function itself (`LoopIdea`'s 404 is instead handled by its one caller,
 * `lib/useLoopTitles.ts`) — this reads the response directly rather than
 * through the shared `request()` helper, whose thrown `Error` doesn't retain
 * the status code needed to tell "never run" apart from a real failure.
 * Flagging this as a guessed convention for review.
 */
async function requestBugHuntLast(id: string): Promise<BugHuntLastRun | null> {
  const res = await fetch(`${BASE_URL}/api/projects/${id}/ideation/bug-hunt/last`, {
    headers: {
      'Content-Type': 'application/json',
      ...(AUTH_TOKEN ? { Authorization: `Bearer ${AUTH_TOKEN}` } : {}),
    },
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`GET /:id/ideation/bug-hunt/last failed: ${res.status} ${text}`);
  }
  return res.json() as Promise<BugHuntLastRun>;
}

export function sseUrl(path: string): string {
  // `new URL` needs a base when BASE_URL is empty (same-origin), which is the default.
  const url = new URL(`${BASE_URL}${path}`, window.location.origin);
  if (AUTH_TOKEN) url.searchParams.set('token', AUTH_TOKEN);
  return url.toString();
}

export interface Project {
  id: string;
  name: string;
  description: string;
  techStack?: string;
  createdAt: string;
  currentLoop: number;
  currentStage: string;
}

/** A project plus its live pipeline status, as served by `GET /api/projects`. */
export interface ProjectSummary extends Project {
  currentStatus: StageStatus | null;
  currentLoopId: string | null;
  awaitingReview: boolean;
  isRunning: boolean;
  hasFailed: boolean;
  /** Free to take a new feature request right now. */
  canStartLoop: boolean;
  blockedReason?: string;
  hasRemote: boolean;
}


// --- App self-update — mirrors backend/src/update/updateChecker.ts's
// UpdateCheck, updateService.ts's UpdateStatusResponse, and applyUpdate.ts's
// UpdateStatusRecord / ApplyUpdateResult.

export type UpdateBlocker =
  | 'disabled'
  | 'unavailable'
  | 'no-remote'
  | 'dirty'
  | 'diverged'
  | 'stage-running';

export interface UpdateCommit {
  sha: string;
  shortSha: string;
  subject: string;
  body: string;
  author: string;
  date: string;
}

export interface UpdateCheck {
  available: boolean;
  behind: number;
  ahead: number;
  currentSha: string;
  targetSha?: string;
  commits: UpdateCommit[];
  files: string[];
  depsChanged: boolean;
  dirty: boolean;
  diverged: boolean;
  blockers: UpdateBlocker[];
  branch: string;
  remoteName: string;
  checkedAt: string;
  fetchError?: string;
  enabled: boolean;
  /** Projects whose Claude stage would be killed by the restart an update causes. */
  runningStages: Array<{ projectId: string; stage: string }>;
}

export interface UpdateNotes {
  markdown: string;
  /** False when these are the raw commit list rather than a Claude summary. */
  generated: boolean;
  summary?: string;
  breaking?: string[];
  fromSha: string;
  toSha: string;
}

export interface VerificationRun {
  command: string;
  ok: boolean;
  output: string;
  durationMs: number;
}

export type UpdatePhase = 'verifying' | 'installing' | 'applying' | 'applied' | 'failed';

export interface UpdateStatusRecord {
  phase: UpdatePhase;
  fromSha: string;
  toSha: string;
  startedAt: string;
  finishedAt?: string;
  verification: VerificationRun[];
  error?: string;
  kind?: string;
  blockers?: UpdateBlocker[];
  depsInstalled?: boolean;
}

export interface ApplyUpdateResult extends UpdateStatusRecord {
  ok: boolean;
}

/**
 * Like `requestRemote`, but for `/api/app/update*`. A refused update carries
 * more than a `kind`: the reader needs the blockers that stopped it, or the
 * verification output that failed, to know what to do next. Those ride on the
 * thrown error rather than being flattened into a message string.
 */
export class UpdateApiError extends Error {
  kind?: string;
  blockers?: UpdateBlocker[];
  verification?: VerificationRun[];
  constructor(message: string, body?: { kind?: string; blockers?: UpdateBlocker[]; verification?: VerificationRun[] }) {
    super(message);
    this.name = 'UpdateApiError';
    this.kind = body?.kind;
    this.blockers = body?.blockers;
    this.verification = body?.verification;
  }
}

async function requestUpdate<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE_URL}${path}`, buildFetchInit(init));
  const contentType = res.headers.get('content-type') ?? '';
  const isJson = contentType.includes('application/json');
  if (!res.ok) {
    if (isJson) {
      const body = (await res.json()) as {
        error?: string;
        message?: string;
        kind?: string;
        blockers?: UpdateBlocker[];
        verification?: VerificationRun[];
      };
      throw new UpdateApiError(body.error ?? body.message ?? `${init?.method ?? 'GET'} ${path} failed: ${res.status}`, body);
    }
    throw new UpdateApiError(`${init?.method ?? 'GET'} ${path} failed: ${res.status} ${await res.text()}`);
  }
  if (res.status === 204) return undefined as unknown as T;
  if (isJson) return res.json() as Promise<T>;
  return res.text() as unknown as Promise<T>;
}

// --- Per-project git remote (attach/push to GitHub etc.) — mirrors
// backend/src/projects/schemas.ts's gitRemoteConfigSchema and
// backend/src/git/remoteClient.ts's RemoteStatusResult exactly. `url` here is
// always the scrubbed form the backend sends; never send a raw credential back.
export interface GitRemoteConfig {
  url: string;
  remoteName: string;
  branch: string;
  autoPush: boolean;
  /** Name of a process.env var holding a PAT — never the token itself. */
  tokenEnvVar?: string;
  attachedAt: string;
  lastPush?: {
    at: string;
    ok: boolean;
    sha?: string;
    branch?: string;
    trigger?: 'manual' | 'loop_completed';
    error?: string;
    /**
     * Did the push actually move the remote branch? A push over an
     * already-published HEAD succeeds while publishing nothing. Absent on
     * `lastPush` records written before the backend persisted this.
     */
    pushed?: boolean;
    /** Working tree had uncommitted changes, which a push never includes. */
    dirty?: boolean;
    /** The auto-commit made just before this push, when there was loose work to capture. */
    committed?: { sha: string; message: string; fileCount: number };
    /** Total push attempts made for this outcome. Absent or 1 when no retry happened. */
    attempts?: number;
    /**
     * `true` only on an interim record written mid-retry-sequence for a
     * transient failure; a final (terminal) record omits this or sets it
     * false, even if it took multiple attempts to get there.
     */
    retrying?: boolean;
    /** Mirrors backend's git/remoteClient.ts RemoteErrorKind. Display-only on the frontend. */
    kind?: 'no-commits' | 'unreachable' | 'auth' | 'non-fast-forward' | 'timeout' | 'rate-limited' | 'server-error' | 'unknown';
  };
  /**
   * Outcome of the most recent Autonomous Mode pull-request attempt
   * (orchestrator/autonomousPullRequest.ts) — the PR counterpart to
   * `lastPush`. Overwritten by each autonomous loop's attempt; a specific
   * loop's own PR link, once opened, also survives on that loop's
   * `loop.json` (`pullRequest`), since this field gets replaced by the next
   * autonomous loop's attempt.
   */
  lastPullRequest?: {
    at: string;
    ok: boolean;
    url?: string;
    number?: number;
    branch: string;
    base: string;
    trigger: 'loop_completed';
    error?: string;
  };
}

export interface RemoteStatus {
  branch: string;
  headSha?: string;
  ahead: number | null;
  behind: number | null;
  dirty: boolean;
  hasUpstreamRef: boolean;
  fetchError?: string;
}

export type RemoteInfo =
  | { configured: false }
  | { configured: true; remote: GitRemoteConfig; status: RemoteStatus };

/** Body for both `PUT /remote` and the optional `remote` on `POST /projects`. */
export interface SetRemoteInput {
  url: string;
  branch?: string;
  remoteName?: string;
  autoPush?: boolean;
  tokenEnvVar?: string;
  verify?: boolean;
}

export interface PushRemoteResult {
  pushed: boolean;
  sha: string;
  branch: string;
  dirty: boolean;
  /** True when loose work was committed by this push rather than left behind. */
  committed: boolean;
  commitSha?: string;
  commitMessage?: string;
  commitFileCount?: number;
  /** Why no commit was made: auto-commit off, a clean tree, or a stage mid-write. */
  commitSkipped?: 'disabled' | 'clean' | 'stage-running';
}

// --- Artifact retention (backend/src/orchestrator/retention.ts). Loop-count-based,
// conservative-by-default pruning of old `loops/<loopId>/` directories and
// their session-index entries.
export interface RetentionPlan {
  keepLoops: number;
  keptLoopIds: string[];
  pruneLoopIds: string[];
  sessionKeysToPrune: string[];
  estimatedBytes: number;
}

export interface RetentionPruneResult {
  at: string;
  ok: boolean;
  trigger: 'manual' | 'loop_completed';
  keepLoops: number;
  prunedLoopIds: string[];
  removedSessionKeys: string[];
  bytesFreed: number;
  error?: string;
}

export interface RetentionInfo {
  enabled: boolean;
  keepLoops: number;
  plan: RetentionPlan;
  lastPrune?: RetentionPruneResult;
}

export const STAGES = [
  'IDEATION',
  'PLANNING',
  'PLAN_REVIEW',
  'AGENT_DESIGN',
  'AGENT_DESIGN_REVIEW',
  'IMPLEMENTATION',
  'IMPLEMENTATION_REVIEW',
  'BUGFIX',
] as const;
export type Stage = (typeof STAGES)[number];

export type StageStatus =
  | 'pending'
  | 'running'
  | 'awaiting_review'
  | 'approved'
  | 'edited'
  | 'rejected'
  | 'failed'
  | 'failed_interrupted'
  | 'completed';

export interface PipelineState {
  projectId: string;
  currentLoopId: string;
  currentStage: Stage;
  currentStatus: StageStatus;
  activeSdkSessionRef?: { loopId: string; stage: Stage };
  updatedAt: string;
}

export interface HistoryEntry {
  ts: string;
  loopId: string;
  fromStage: Stage | null;
  toStage: Stage;
  status: StageStatus;
  actor: 'system' | 'human' | 'claude';
  note?: string;
}

export interface ResumableInfo {
  resumable: boolean;
  sdkSessionId?: string;
  reason?: string;
}

export interface SpendRecord {
  costUsd: number;
  runs: number;
  updatedAt: string;
  /**
   * Cumulative tokens for this `{loop, stage}` bucket. All optional — ledgers
   * written before token accounting existed omit them entirely.
   */
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
}

/** A rough pre-run token estimate for a not-yet-run (or already-run) stage,
 * derived by the planning stage and surfaced next to actual spend for comparison. */
export interface StageTokenEstimate {
  estimatedTokens: number;
  rationale: string;
}

export interface StateAndHistory {
  state: PipelineState | null;
  history: HistoryEntry[];
  resumable: ResumableInfo;
  /** Keyed `"<loopId>:<STAGE>"`. */
  spend: Record<string, SpendRecord>;
  /** Keyed `"<loopId>:<STAGE>"`, same convention as `spend`. `{}` when `state` is null. */
  tokenEstimates: Record<string, StageTokenEstimate>;
  /** Server-wide: does a review decision chain straight into the next stage? */
  autoAdvance: boolean;
  /** Loop-scoped Autonomous Mode flag (orchestrator/autonomousMode.ts) for the current loop. False when no loop is active. */
  autonomous: boolean;
  /** Present only once a record exists — i.e. the flag was set at least once for this loop. */
  autonomousUpdatedAt?: string;
  autonomousUpdatedBy?: 'human' | 'system';
  /** Loop-scoped model choice for the current loop's pipeline stages. Defaults to `'inherit'` server-side. */
  model?: LoopModelAlias;
  /** Present only once a record exists — i.e. the field was set at least once for this loop. */
  modelUpdatedAt?: string;
}

export type IdeationSource = 'human' | 'suggestion' | 'bug_hunt';
export type IdeationStatus = 'pending' | 'consumed' | 'archived';
/**
 * Feature vs. bug report. Defaulted server-side to `'feature'` for every
 * pre-existing entry, so this is never optional here — mirrors
 * `backend/src/projects/schemas.ts`'s `ideationKindSchema`.
 */
export type IdeationKind = 'feature' | 'bug';

export interface IdeationEntry {
  id: string;
  source: IdeationSource;
  status: IdeationStatus;
  createdAt: string;
  title: string;
  fileName: string;
  body: string;
  consumedAt?: string;
  loopId?: string;
  fromCommits?: string[];
  kind: IdeationKind;
}

export interface IdeationInbox {
  entries: IdeationEntry[];
  canStartLoop: boolean;
  blockedReason?: string;
}

export interface ScanResult {
  started: boolean;
  reason?: string;
  commits?: number;
  headSha?: string;
}

/**
 * `POST /:id/ideation/bug-hunt`'s success shape — mirrors `ScanResult`'s
 * `{started, reason?}` core. Unlike the commit-delta scan (which can 200 with
 * `started: false` when there's nothing new to scan), the Bug Hunt route has
 * no such no-op case: it either 202s `{started: true}` or refuses outright
 * (503 no generator registered, 409 already running for this project), both
 * of which surface as a thrown `Error` from `request()` exactly like any
 * other refusal in this file.
 */
export interface BugHuntStartResult {
  started: boolean;
  reason?: string;
}

/**
 * `GET /:id/ideation/bug-hunt/last`'s success body — see `api.getLastBugHunt`.
 * The route returns the more recent of a success record (`ok: true`, with
 * `bugsFound`) and a failure record (`ok: false`, with `error` and no
 * `bugsFound`), which is why everything but `ok` is optional here: a record
 * written before `ok` existed still parses (the route defaults it), and a
 * failure record carries no count. `at` is optional for the same reason the
 * backend's own `BugHuntLastRecord` makes it optional — a truncated or
 * hand-edited record can lack it, and it sorts oldest rather than 500ing.
 */
export interface BugHuntLastRun {
  ok: boolean;
  at?: string;
  headSha?: string;
  bugsFound?: number;
  error?: string;
}

export interface PlanArtifact {
  frontmatter: {
    summary?: string;
    risks?: string[];
    openQuestions?: Array<{ question: string; options: string[] }>;
    /** Per-stage token estimates for the loop's remaining Claude stages. */
    stageEstimates?: Array<{ stage: string; estimatedTokens: number; rationale: string }>;
  } & Record<string, unknown>;
  markdown: string;
}

export interface AgentTeamMember {
  name: string;
  description: string;
  systemPrompt: string;
  tools?: string[];
  model?: string;
  maxTurns?: number;
  permissionMode?: string;
  rationale: string;
}

export interface AgentTeamArtifact {
  orchestrationNotes: string;
  agents: AgentTeamMember[];
  /** Questions a human reviewer should weigh in on before this team is approved. Same shape as PlanArtifact's. */
  openQuestions: Array<{ question: string; options: string[] }>;
}

export interface ImplementationCompletion {
  summary: string;
  knownIssues: string[];
  filesTouched: string[];
  /** Questions a human reviewer should weigh in on before this implementation is approved. Same shape as PlanArtifact's. */
  openQuestions: Array<{ question: string; options: string[] }>;
  agentInvocationsSummary?: { count: number; subagents: string[] };
}

/**
 * Which subagents Implementation actually invoked, versus which Agent Design
 * proposed (`implementation/agent-team-utilization.json`), as served by
 * `GET /:id/loops/:loopId/implementation/agent-team-utilization`. Optional
 * like `ImplementationCompletion` — absent (404) for loops recorded before
 * this artifact existed.
 */
export interface AgentTeamUtilization {
  proposedAgents: string[];
  invokedAgents: string[];
  unusedAgents: string[];
  unexpectedInvocations: string[];
  invocationCounts: Record<string, number>;
  utilizationRate: number;
}

export interface BugfixReportArtifact {
  frontmatter: {
    learningsCount?: number;
    /**
     * Ideation-entry ids of the open bug reports the run claimed to have
     * fixed. Written only when non-empty, so absent is the normal case (and
     * the only case for any report from before loop-0030). These entries were
     * auto-archived by `submit_learnings` on the strength of that claim — see
     * CLAUDE.md's note on the audit trail: rendering this artifact somewhere
     * is currently the only in-GUI way a human could see which ones.
     */
    addressedBugIds?: string[];
  } & Record<string, unknown>;
  markdown: string;
}

/**
 * The idea snapshot a loop was planned against (`loops/<loopId>/idea.md`),
 * as served by `GET /:id/loops/:loopId/idea`. 404s (no snapshot — pruned by
 * retention, or a loop that predates this feature) are a normal, permanent
 * state, not an error to surface; see `lib/useLoopTitles.ts`, which is the
 * one place that degrades a missing/failed fetch into "no title available".
 */
export interface LoopIdea {
  ideaId?: string;
  title?: string;
  source?: string;
}

export interface KnowledgeEntry {
  id: string;
  loopId: string;
  category: string;
  title: string;
  body: string;
  tags: string[];
  createdAt: string;
}

export type ReviewStatus = 'approved' | 'edited' | 'rejected';

export interface ReviewInput {
  status: ReviewStatus;
  editedContent?: string;
  notes?: string;
  rewindTo?: Stage;
  /**
   * Defer the next stage's *start* instead of auto-advancing into it now.
   * Every synchronous consequence of the decision (review.json, the edited
   * artifact, agent-team promotion, an IMPLEMENTATION_REVIEW revert) still
   * happens immediately — see orchestrator.ts's `ApplyReviewInput.schedule`.
   * Note `applyReview` branches on this *before* consulting auto-advance, so a
   * schedule arms the stage even with AUTO_ADVANCE off.
   */
  schedule?: ScheduleTrigger;
  /** Resubmit past a 409 `high_usage_warning` from this same call. */
  acknowledgeRisks?: boolean;
  /**
   * Reviewer answers to the gate's structured open questions, keyed by
   * question text. Applies to all three review gates (PLAN_REVIEW,
   * AGENT_DESIGN_REVIEW, IMPLEMENTATION_REVIEW) — each gate's artifact
   * carries its own `openQuestions` in the same shape.
   */
  questionAnswers?: Array<{ question: string; answer: string }>;
}

export interface UsageWindow {
  utilization: number | null;
  resetsAt: string | null;
  minutesToReset: number | null;
}

export interface PlanUsage {
  enabled: boolean;
  available: boolean;
  /** Server-computed: the 5-hour window is barely used and about to reset. */
  lowCostWindow: boolean;
  fiveHour?: UsageWindow;
  sevenDay?: { utilization: number | null; resetsAt: string | null };
  subscriptionType: string | null;
  thresholds: { maxUtilizationPct: number; maxMinutesToReset: number };
  checkedAt: string;
  stale?: boolean;
}

/** Mirrors `claude/planUsageService.ts`'s `HighUsageBreach` — one usage window
 * that was at or above the configured threshold when a gated route refused. */
export interface HighUsageBreach {
  window: 'five_hour' | 'seven_day';
  utilizationPct: number;
  resetsAt: string | null;
}

// --- Task Scheduler (backend/src/orchestrator/scheduler.ts) — mirrors
// projects/schemas.ts's scheduleTriggerSchema / scheduledTaskSchema /
// retryScheduleSuggestionSchema / scheduleRunLogSchema. The read
// (`getSchedule`), the consent-gated retry-suggestion accept/dismiss calls,
// and `ReviewInput.schedule` (ReviewPage's "when to start the next stage"
// picker) are wired up, as is the standalone create/cancel affordance
// (`ScheduledTaskPanel`, mounted on ProjectDetailPage).
export type ScheduleTrigger =
  | { type: 'at'; runAt: string }
  | { type: 'next_5h_reset' }
  | { type: 'next_weekly_reset' };

export interface ScheduledTask {
  id: string;
  loopId: string;
  stage: Stage;
  trigger: ScheduleTrigger;
  createdAt: string;
  fallbackAt?: string;
  /**
   * The absolute instant this task fires on, resolved once when it was created
   * and never recomputed — for a reset trigger, the usage window's `resets_at`
   * as reported at that moment, clamped to `fallbackAt`. This is the honest
   * thing to show a user: "at the next weekly reset" names a rule, `dueAt`
   * names the time. Optional — tasks created before the field existed have none.
   */
  dueAt?: string;
  /**
   * Whether the window was already over the high-usage threshold when this was
   * created. When true the task may also fire *early*, as soon as that window
   * recovers; when false it waits for `dueAt` and nothing else.
   */
  createdWhileConstrained?: boolean;
  resumeIfAvailable?: boolean;
  resume?: boolean;
}

/**
 * A reactive, consent-gated suggestion offered after a stage fails while plan
 * usage is high — never auto-accepted. See `retryScheduleSuggestionSchema`.
 */
export interface RetryScheduleSuggestion {
  id: string;
  loopId: string;
  stage: Stage;
  createdAt: string;
  trigger: ScheduleTrigger;
  window: 'five_hour' | 'seven_day';
  utilizationPct: number;
  resetsAt: string | null;
  reason: string;
}

export interface ScheduleRunLog {
  at: string;
  ok: boolean;
  taskId: string;
  loopId: string;
  stage: Stage;
  trigger: ScheduleTrigger;
  /** Which condition actually made it due: its recorded deadline, or the plan's
   *  usage dropping back under the high-usage threshold. Optional — run logs
   *  written before the field existed still parse. */
  dueReason?: 'deadline' | 'capacity';
  error?: string;
}

/** `GET /:id/schedule`'s response shape. */
export interface ScheduleInfo {
  enabled: boolean;
  pollIntervalMs: number;
  task?: ScheduledTask;
  lastRun?: ScheduleRunLog;
  suggestion?: RetryScheduleSuggestion;
  /** A live read of the matching usage window when the active task is a reset trigger. */
  usageHint?: { utilization: number | null; resetsAt: string | null };
}

// --- Autonomous Mode (orchestrator/autonomousMode.ts) — mirrors
// projects/schemas.ts's autonomousModeStateSchema exactly. Loop-scoped: set
// via `POST /:id/loops`'s `autonomous` flag, read back on `GET /:id/state`,
// and toggled off (never on) via `PUT /:id/autonomous`.
export interface AutonomousModeState {
  enabled: boolean;
  updatedAt: string;
  updatedBy: 'human' | 'system';
}

// --- Per-loop model picker — mirrors projects/schemas.ts's
// LOOP_MODEL_ALIASES/LoopModelAlias exactly. Loop-scoped and fixed for the
// whole loop: set via `POST /:id/loops`'s `model` field, read back on
// `GET /:id/state`. There is deliberately no later "change it" control, unlike
// Autonomous Mode's off-switch — see ModelChoice.tsx.
export const LOOP_MODEL_ALIASES = ['inherit', 'haiku', 'sonnet', 'opus'] as const;
export type LoopModelAlias = (typeof LOOP_MODEL_ALIASES)[number];

/**
 * One selectable model as `GET /api/app/models` reports it — mirrors
 * `claude/modelCatalog.ts`'s `ModelCatalogRow`. `value` is a literal display
 * string, not necessarily a bare alias (a real probe reports rows like
 * `claude-fable-5[1m]`), so never parse it.
 */
export interface ModelCatalogRow {
  value: string;
  /** Canonical wire id `value` resolves to, when the CLI reports one. */
  resolvedModel?: string;
  displayName: string;
  description: string;
}

/**
 * Mirrors `claude/modelCatalog.ts`'s `ModelCatalog`. Like `PlanUsage`, the
 * route is always 200 and `available: false` is the normal "nothing to show"
 * answer (probe unregistered, API-key auth, SDK rename, timeout) — every
 * consumer must fail *open* on it and offer every model, never fail closed.
 */
export interface ModelCatalog {
  enabled: boolean;
  /** True only when the probe answered with at least one row. */
  available: boolean;
  models: ModelCatalogRow[];
  checkedAt: string;
  /** Served from a cached result after a failed refresh. */
  stale?: boolean;
}

/**
 * Does `alias` name a model in this catalog? Mirrors the backend predicate in
 * `claude/modelCatalog.ts`'s `evaluateModelSupport` — case-insensitive against
 * a row's `value` *or* its `resolvedModel` — so the picker and the server can't
 * disagree about which aliases are selectable.
 *
 * Fail-open: with no catalog, or an unavailable/empty one, every alias is
 * treated as supported.
 */
export function isModelInCatalog(alias: string, catalog?: ModelCatalog): boolean {
  if (!catalog || !catalog.available || catalog.models.length === 0) return true;
  const wanted = alias.trim().toLowerCase();
  return catalog.models.some(
    (row) =>
      row.value.toLowerCase() === wanted ||
      (row.resolvedModel != null && row.resolvedModel.toLowerCase() === wanted),
  );
}

export const api = {
  health: () => request<{ status: string }>('/health'),

  listProjects: () => request<ProjectSummary[]>('/api/projects'),
  getProject: (id: string) => request<Project>(`/api/projects/${id}`),
  /** Permanently removes a project. `confirmName` must equal the project's name. */
  deleteProject: (id: string, confirmName: string) =>
    request<void>(`/api/projects/${id}`, {
      method: 'DELETE',
      body: JSON.stringify({ confirmName }),
    }),
  getPlanUsage: () => request<PlanUsage>('/api/app/usage'),
  /**
   * The account's selectable models. Always 200 — a server with no probe
   * answers `{ available: false, models: [] }`. Treat it as a per-account
   * fact, not a live signal: cache it hard (staleTime >= 5 min) and never
   * poll it, since every cold read spawns a CLI subprocess.
   */
  getAppModels: () => request<ModelCatalog>('/api/app/models'),
  createProject: (input: {
    name: string;
    description: string;
    techStack?: string;
    /** Attach (and adopt, if it already has history) a remote at creation time. */
    remote?: SetRemoteInput;
  }) =>
    request<Project & { remote?: GitRemoteConfig; remoteError?: string }>('/api/projects', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  getState: (id: string) => request<StateAndHistory>(`/api/projects/${id}/state`),
  /**
   * Autonomous Mode's human-facing toggle — `PUT /:id/autonomous`. Only ever
   * used to turn it *off*; it's opted into at loop start (`startLoop`'s
   * `autonomous` flag) instead. 404s when the project has no active loop.
   */
  setAutonomousMode: (id: string, enabled: boolean) =>
    request<AutonomousModeState>(`/api/projects/${id}/autonomous`, {
      method: 'PUT',
      body: JSON.stringify({ enabled }),
    }),
  /**
   * Either promote an existing ideation entry, or supply a fresh idea inline.
   * `acknowledgeRisks: true` resubmits past a 409 `high_usage_warning` from a
   * prior call with the same input.
   */
  startLoop: (
    id: string,
    input:
      | { ideationEntryId: string; autonomous?: boolean; model?: LoopModelAlias }
      | { title: string; ideaMarkdown: string; autonomous?: boolean; model?: LoopModelAlias },
    opts: { acknowledgeRisks?: boolean; schedule?: ScheduleTrigger } = {},
  ) =>
    request<PipelineState>(`/api/projects/${id}/loops`, {
      method: 'POST',
      body: JSON.stringify({ ...input, ...opts }),
    }),
  startStage: (id: string, opts: { resume?: boolean; acknowledgeRisks?: boolean } = {}) =>
    request<PipelineState>(`/api/projects/${id}/stage/start`, {
      method: 'POST',
      body: JSON.stringify({ resume: opts.resume ?? false, acknowledgeRisks: opts.acknowledgeRisks }),
    }),
  completeStageStub: (id: string, summary: string) =>
    request<PipelineState>(`/api/projects/${id}/stage/complete-stub`, {
      method: 'POST',
      body: JSON.stringify({ summary }),
    }),
  review: (id: string, input: ReviewInput) =>
    request<PipelineState>(`/api/projects/${id}/stage/review`, { method: 'POST', body: JSON.stringify(input) }),

  getPlan: (id: string, loopId: string) => request<PlanArtifact>(`/api/projects/${id}/loops/${loopId}/plan`),
  getAgentTeam: (id: string, loopId: string) =>
    request<AgentTeamArtifact>(`/api/projects/${id}/loops/${loopId}/agent-team`),
  updateAgentTeamMember: (
    id: string,
    loopId: string,
    name: string,
    input: Omit<AgentTeamMember, 'name'>,
  ) =>
    request<AgentTeamMember>(`/api/projects/${id}/loops/${loopId}/agent-team/${name}`, {
      method: 'PUT',
      body: JSON.stringify(input),
    }),
  getImplementationDiff: (id: string, loopId: string) =>
    request<string>(`/api/projects/${id}/loops/${loopId}/implementation/diff`),
  getImplementationCompletion: (id: string, loopId: string) =>
    request<ImplementationCompletion>(`/api/projects/${id}/loops/${loopId}/implementation/completion`),
  getAgentTeamUtilization: (id: string, loopId: string) =>
    request<AgentTeamUtilization>(`/api/projects/${id}/loops/${loopId}/implementation/agent-team-utilization`),
  getBugfixReport: (id: string, loopId: string) =>
    request<BugfixReportArtifact>(`/api/projects/${id}/loops/${loopId}/bugfix/report`),
  getLoopIdea: (id: string, loopId: string) =>
    request<LoopIdea>(`/api/projects/${id}/loops/${loopId}/idea`),

  getKnowledge: (id: string, filter?: { category?: string; tag?: string }) => {
    const params = new URLSearchParams();
    if (filter?.category) params.set('category', filter.category);
    if (filter?.tag) params.set('tag', filter.tag);
    const qs = params.toString();
    return request<KnowledgeEntry[]>(`/api/projects/${id}/knowledge${qs ? `?${qs}` : ''}`);
  },
  getKnowledgeIndex: (id: string) => request<string>(`/api/projects/${id}/knowledge/index`),

  getIdeation: (id: string) => request<IdeationInbox>(`/api/projects/${id}/ideation`),
  createIdeationEntry: (id: string, input: { title: string; body: string }) =>
    request<IdeationEntry>(`/api/projects/${id}/ideation`, { method: 'POST', body: JSON.stringify(input) }),
  updateIdeationEntry: (
    id: string,
    entryId: string,
    input: { title?: string; body?: string; status?: 'pending' | 'archived' },
  ) =>
    request<IdeationEntry>(`/api/projects/${id}/ideation/${entryId}`, {
      method: 'PUT',
      body: JSON.stringify(input),
    }),
  deleteIdeationEntry: (id: string, entryId: string) =>
    request<void>(`/api/projects/${id}/ideation/${entryId}`, { method: 'DELETE' }),
  scanRepo: (id: string) =>
    request<ScanResult>(`/api/projects/${id}/ideation/scan`, { method: 'POST' }),
  /**
   * Bug Fix Mode's human-authored entry point — `POST /:id/ideation/bugs`.
   * A distinct path from `createIdeationEntry` (features): a fixed
   * title/description/trigger shape instead of free-form Markdown, always
   * `kind: 'bug'`, `source: 'human'`. Mirrors `createIdeationEntry`'s
   * signature and error handling exactly (plain `request()`, throws on 400).
   */
  createBugReport: (id: string, input: { title: string; description: string; trigger: string }) =>
    request<IdeationEntry>(`/api/projects/${id}/ideation/bugs`, { method: 'POST', body: JSON.stringify(input) }),
  /**
   * On-demand full-repo Bug Hunt scan — `POST /:id/ideation/bug-hunt`. Unlike
   * `scanRepo`, this has no "nothing new to scan" 200 case; every refusal
   * (503 no generator, 409 already running) throws via `request()`'s normal
   * non-ok handling.
   */
  startBugHunt: (id: string) =>
    request<BugHuntStartResult>(`/api/projects/${id}/ideation/bug-hunt`, { method: 'POST' }),
  /** See `requestBugHuntLast` for why this doesn't go through `request()`. */
  getLastBugHunt: (id: string) => requestBugHuntLast(id),

  getRemote: (id: string, opts: { refresh?: boolean } = {}) =>
    requestRemote<RemoteInfo>(`/api/projects/${id}/remote${opts.refresh ? '?refresh=true' : ''}`),
  setRemote: (id: string, input: SetRemoteInput) =>
    requestRemote<RemoteInfo>(`/api/projects/${id}/remote`, { method: 'PUT', body: JSON.stringify(input) }),
  deleteRemote: (id: string) => requestRemote<void>(`/api/projects/${id}/remote`, { method: 'DELETE' }),
  pushRemote: (id: string, opts: { force?: boolean } = {}) =>
    requestRemote<PushRemoteResult>(`/api/projects/${id}/remote/push`, {
      method: 'POST',
      body: JSON.stringify(opts),
    }),
  adoptRemote: (id: string) => requestRemote<RemoteInfo>(`/api/projects/${id}/remote/adopt`, { method: 'POST' }),
  getRetentionPreview: (id: string, keepLoops?: number) =>
    request<RetentionInfo>(`/api/projects/${id}/retention${keepLoops ? `?keepLoops=${keepLoops}` : ''}`),
  pruneRetention: (id: string, keepLoops?: number) =>
    request<RetentionPruneResult>(`/api/projects/${id}/retention/prune`, {
      method: 'POST',
      body: JSON.stringify(keepLoops ? { keepLoops } : {}),
    }),

  // Task Scheduler reads, create, cancel, and the consent-gated
  // retry-suggestion actions. A task may also be created inline by a review
  // decision (`ReviewInput.schedule` on `review()` above) or by
  // `POST /:id/loops`; `createSchedule` is the standalone path.
  getSchedule: (id: string) => request<ScheduleInfo>(`/api/projects/${id}/schedule`),
  getScheduleHistory: (id: string, limit?: number) =>
    request<{ entries: ScheduleRunLog[] }>(`/api/projects/${id}/schedule/history${limit ? `?limit=${limit}` : ''}`),
  createSchedule: (id: string, input: { trigger: ScheduleTrigger; resume?: boolean }) =>
    request<ScheduledTask>(`/api/projects/${id}/schedule`, {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  /**
   * `DELETE /:id/schedule` — 404s when there is no pending task.
   *
   * The explicit `body: JSON.stringify({})` here is now redundant but
   * harmless (kept for clarity/defensiveness): `request()` → `buildFetchInit`
   * defaults an empty JSON body automatically for any non-GET/HEAD call that
   * doesn't supply one, for the reason documented on `buildFetchInit` near
   * the top of this file. Same applies to `deleteProject` and
   * `pruneRetention` above, which send their own bodies for other reasons
   * (`deleteProject` needs `confirmName`; `pruneRetention` needs `keepLoops`
   * when supplied) and would now get the same default if they didn't.
   */
  cancelSchedule: (id: string) =>
    request<ScheduledTask>(`/api/projects/${id}/schedule`, {
      method: 'DELETE',
      body: JSON.stringify({}),
    }),
  acceptRetrySuggestion: (id: string) =>
    request<ScheduledTask>(`/api/projects/${id}/schedule/retry-suggestion/accept`, {
      method: 'POST',
      body: JSON.stringify({ acknowledgeRisks: true }),
    }),
  dismissRetrySuggestion: (id: string) =>
    request<RetryScheduleSuggestion>(`/api/projects/${id}/schedule/retry-suggestion/dismiss`, {
      method: 'POST',
    }),

  // App self-update — see `requestUpdate` for why these don't use `request`.
  getUpdate: (opts: { refresh?: boolean } = {}) =>
    requestUpdate<UpdateCheck>(`/api/app/update${opts.refresh ? '?refresh=true' : ''}`),
  getUpdateNotes: () => requestUpdate<UpdateNotes | undefined>('/api/app/update/notes'),
  getUpdateStatus: () => requestUpdate<UpdateStatusRecord | undefined>('/api/app/update/status'),
  applyUpdate: (targetSha: string) =>
    requestUpdate<ApplyUpdateResult>('/api/app/update/apply', {
      method: 'POST',
      body: JSON.stringify({ targetSha }),
    }),
};
