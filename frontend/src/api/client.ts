// Empty means "same origin as this page". In dev that's the Vite server, which
// proxies /api and /health through to the backend (see vite.config.ts); in a
// deployment it's whatever reverse proxy serves the built assets. Either way the
// browser talks to one host, so opening the GUI from another machine works.
// Set VITE_API_BASE_URL to point at a backend on a different origin.
const BASE_URL = import.meta.env.VITE_API_BASE_URL ?? '';
const AUTH_TOKEN = import.meta.env.VITE_API_AUTH_TOKEN as string | undefined;

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE_URL}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(AUTH_TOKEN ? { Authorization: `Bearer ${AUTH_TOKEN}` } : {}),
      ...init?.headers,
    },
  });
  if (!res.ok) {
    // Prefer the server's own sentence over a status-code blob. Several
    // refusals here are ones the operator has to act on rather than retry —
    // a pre-loop sync block (`code/` diverged from its remote) explains the
    // remedy in its message, and rendering the raw body would bury it.
    const text = await res.text();
    let message: string | undefined;
    try {
      const body = JSON.parse(text) as { error?: string; message?: string };
      message = body.message ?? body.error;
    } catch {
      // Not JSON — fall through to the raw text below.
    }
    throw new Error(message ?? `${init?.method ?? 'GET'} ${path} failed: ${res.status} ${text}`);
  }
  const contentType = res.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) return res.json() as Promise<T>;
  return res.text() as unknown as Promise<T>;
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
  const res = await fetch(`${BASE_URL}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(AUTH_TOKEN ? { Authorization: `Bearer ${AUTH_TOKEN}` } : {}),
      ...init?.headers,
    },
  });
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
  const res = await fetch(`${BASE_URL}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(AUTH_TOKEN ? { Authorization: `Bearer ${AUTH_TOKEN}` } : {}),
      ...init?.headers,
    },
  });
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

export interface StateAndHistory {
  state: PipelineState | null;
  history: HistoryEntry[];
  resumable: ResumableInfo;
  /** Keyed `"<loopId>:<STAGE>"`. */
  spend: Record<string, SpendRecord>;
  /** Server-wide: does a review decision chain straight into the next stage? */
  autoAdvance: boolean;
}

export type IdeationSource = 'human' | 'suggestion';
export type IdeationStatus = 'pending' | 'consumed' | 'archived';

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

export interface PlanArtifact {
  frontmatter: { summary?: string; risks?: string[]; openQuestions?: string[] } & Record<string, unknown>;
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
}

export interface ImplementationCompletion {
  summary: string;
  knownIssues: string[];
  filesTouched: string[];
}

export interface BugfixReportArtifact {
  frontmatter: { learningsCount?: number } & Record<string, unknown>;
  markdown: string;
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
  /** Either promote an existing ideation entry, or supply a fresh idea inline. */
  startLoop: (id: string, input: { ideationEntryId: string } | { title: string; ideaMarkdown: string }) =>
    request<PipelineState>(`/api/projects/${id}/loops`, { method: 'POST', body: JSON.stringify(input) }),
  startStage: (id: string, opts: { resume?: boolean } = {}) =>
    request<PipelineState>(`/api/projects/${id}/stage/start`, {
      method: 'POST',
      body: JSON.stringify({ resume: opts.resume ?? false }),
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
  getBugfixReport: (id: string, loopId: string) =>
    request<BugfixReportArtifact>(`/api/projects/${id}/loops/${loopId}/bugfix/report`),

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
