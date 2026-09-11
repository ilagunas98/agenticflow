import 'dotenv/config';
import path from 'node:path';
import { z } from 'zod';

const envSchema = z.object({
  ANTHROPIC_API_KEY: z.string().optional(),
  PORT: z.coerce.number().int().positive().default(4100),
  AUTH_TOKEN: z.string().optional(),
  DATA_DIR: z.string().default('./data'),
  MAX_CONCURRENT_STAGE_RUNS: z.coerce.number().int().positive().default(2),
  // Chain straight into the next Claude stage after a review decision or a loop
  // start, instead of waiting for a human to click Start each time. Review gates
  // themselves are never auto-decided — this only automates the "go" that
  // follows a decision. Set false to supervise every stage launch.
  AUTO_ADVANCE: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  // Repo-watcher / suggestion generator: speculative, read-only, runs after every
  // Implementation and Bug Fix stage — hence a small model and a tight turn cap.
  SUGGESTIONS_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  SUGGESTIONS_MODEL: z.string().default('claude-haiku-4-5-20251001'),
  SUGGESTIONS_MAX_TURNS: z.coerce.number().int().positive().default(12),
  // On-demand Bug Hunt generator (watcher/bugHuntGenerator.ts): a full-repo,
  // read-only scan for latent bugs, triggered explicitly via
  // POST /:id/ideation/bug-hunt rather than after every stage completion like
  // the suggestion scan. Its own model/turn budget, independently tunable from
  // SUGGESTIONS_*, since a full-repo bug hunt is a heavier read than a
  // since-last-commit diff scan.
  BUG_HUNT_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  BUG_HUNT_MODEL: z.string().default('claude-haiku-4-5-20251001'),
  BUG_HUNT_MAX_TURNS: z.coerce.number().int().positive().default(30),
  // The repo orientation map injected into every stage prompt, so a stage starts
  // oriented instead of re-surveying `code/` with Glob/Grep/Read on every cold
  // session. Refreshed on the same cheap model as suggestions; disabling it
  // falls back to the deterministic mechanical map, never to nothing.
  REPO_MAP_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  REPO_MAP_MAX_TURNS: z.coerce.number().int().positive().default(15),
  REPO_MAP_MAX_CHARS: z.coerce.number().int().positive().default(12000),
  REPO_MAP_MAX_FILES: z.coerce.number().int().positive().default(400),
  // The "cheap usage window" banner. Reads the Claude plan's rate-limit
  // utilization via an experimental Agent SDK API by spawning a CLI subprocess
  // that is never sent a prompt — zero model tokens, but one process spawn per
  // cache miss, hence the generous TTL. The API is documented as unstable; if
  // it is renamed the banner silently stops appearing rather than erroring.
  USAGE_BANNER_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  // Show the nudge only when the 5-hour window is below this much used...
  USAGE_LOW_UTILIZATION_PCT: z.coerce.number().min(0).max(100).default(50),
  // ...and resets within this many minutes, i.e. the headroom is about to expire.
  USAGE_RESET_WINDOW_MINUTES: z.coerce.number().int().positive().default(60),
  USAGE_CHECK_TTL_MS: z.coerce.number().int().positive().default(300000),
  USAGE_PROBE_TIMEOUT_MS: z.coerce.number().int().positive().default(20000),
  // Threshold above which a stage failure that never called its submission
  // tool (StageSubmissionMissingError) is treated as plausibly rate-limit
  // caused, and a scheduled-retry suggestion is offered. Inherits
  // USAGE_BANNER_ENABLED's kill switch implicitly, since getPlanUsage()
  // already returns available:false (and therefore zero breaches) when that
  // probe is off or absent — same "decorative when absent" posture as the
  // usage banner, no separate kill switch needed.
  USAGE_HIGH_UTILIZATION_PCT: z.coerce.number().min(0).max(100).default(90),
  // The lower utilization bar applied when the upcoming stage's own
  // Planning-time estimate is large; expected to be set lower than
  // USAGE_HIGH_UTILIZATION_PCT.
  USAGE_ELEVATED_UTILIZATION_PCT: z.coerce.number().min(0).max(100).default(60),
  // Token estimate (from Planning's stageEstimates) above which a stage counts
  // as "large" enough to apply the elevated (lower) utilization bar.
  USAGE_LARGE_STAGE_ESTIMATE_TOKENS: z.coerce.number().int().positive().default(150000),
  // --- Model catalog. Asks the CLI which models this account can select, by
  // the same never-prompted control-request spawn the usage probe uses (zero
  // model tokens, one process spawn per cache miss). Best-effort and fail-open
  // throughout: unregistered, disabled, renamed, timed out or empty all mean
  // "unknown", and callers proceed exactly as they do today.
  MODEL_CATALOG_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  // The catalog changes only when the account's plan does, so cache it long.
  MODEL_CATALOG_TTL_MS: z.coerce.number().int().positive().default(1800000),
  MODEL_PROBE_TIMEOUT_MS: z.coerce.number().int().positive().default(20000),
  // Per-project git remote (GitHub etc.) push/fetch/ls-remote operations. A generous
  // but finite bound — see git/remoteClient.ts's remoteGit() for why this must never
  // be allowed to hang (GIT_TERMINAL_PROMPT=0 alone isn't enough for e.g. a stalled
  // TCP connection to an unreachable host).
  GIT_PUSH_TIMEOUT_MS: z.coerce.number().int().positive().default(30000),
  // --- Auto-push retry (orchestrator/remoteSync.ts's triggerRemotePush).
  // Bounded exponential backoff applied only to *transient* push failures
  // (timeout / rate-limited / server-error — see
  // git/remoteClient.ts's isRetryablePushError); auth, non-fast-forward,
  // unreachable, no-commits and unknown all stay single-attempt.
  REMOTE_PUSH_RETRY_MAX_RETRIES: z.coerce.number().int().min(0).max(10).default(4),
  REMOTE_PUSH_RETRY_BASE_DELAY_MS: z.coerce.number().int().positive().default(1000),
  REMOTE_PUSH_RETRY_MAX_DELAY_MS: z.coerce.number().int().positive().default(30000),
  // Server-wide kill switch for autoPush, independent of each project's own
  // `remote.autoPush` flag — flip off to freeze all outbound pushes without
  // touching per-project config.
  // Server-wide kill switch for the commit that runs before a push. Off means
  // a push publishes committed history only, exactly as it did before
  // auto-commit existed.
  AUTO_COMMIT_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  // Turn cap for the read-only commit-message call. Small: it reads a diff and
  // calls one tool, and a failure just falls back to the mechanical summary.
  COMMIT_MESSAGE_MAX_TURNS: z.coerce.number().int().positive().default(8),
  // --- Workspace guard (claude/hooks/writeConfinement.ts +
  // orchestrator/strayWriteGuard.ts). Confines a stage's file writes to its own
  // code/ tree and reports anything that dirties the checkout the server runs
  // from. Scoped by MIRROR_REPO_PATH: unset, there is no parent checkout to
  // protect and the backstop no-ops, so tests are unaffected either way.
  WORKSPACE_GUARD_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  // --- Mirror: keep this checkout and the pipeline's dev copy of it in step
  // through their shared remote (orchestrator/mirrorSync.ts). Unset
  // MIRROR_REPO_PATH disables it, which is why tests and any other checkout are
  // unaffected without needing the kill switch.
  MIRROR_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  MIRROR_REPO_PATH: z.string().optional(),
  MIRROR_BRANCH: z.string().default('master'),
  MIRROR_TOKEN_ENV_VAR: z.string().optional(),
  AUTO_PUSH_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  // --- App self-update (update/). Reuses the MIRROR_* block above wholesale:
  // the repo being updated IS the mirror checkout the server runs from, and its
  // remote is the update source. Unset MIRROR_REPO_PATH therefore disables
  // updates too, without needing this kill switch.
  UPDATE_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  // How stale a cached update check may be before the next caller pays for a
  // network fetch. The GUI polls, and several browser tabs poll independently,
  // so without this every tab would be its own fetch.
  UPDATE_CHECK_TTL_MS: z.coerce.number().int().nonnegative().default(60000),
  // Wall clock applied to EACH pre-merge shell-out separately — the dependency
  // install, then every UPDATE_VERIFY_COMMANDS entry in turn — not to all of
  // them together (applyUpdate.ts's `runCommand` takes this per invocation and
  // SIGKILLs that one child). So the worst case an operator waits is roughly
  // this times (1 + number of commands); budget accordingly before adding a
  // fourth command, rather than reading this as a total.
  UPDATE_VERIFY_TIMEOUT_MS: z.coerce.number().int().positive().default(600000),
  // What must pass, in a throwaway worktree at the incoming commit, before the
  // live checkout is allowed to fast-forward onto it (applyUpdate runs these
  // there, then removes the worktree, then `merge --ff-only`). Comma-separated;
  // an empty value means no verification at all (the pre-update behaviour).
  // Overridable so the test suite can substitute something that never shells
  // out to npm.
  //
  // Ordered cheapest-first, because they run sequentially and the first failure
  // is what the operator sees: backend type-check, then the frontend build,
  // then the frontend test suite. The build must precede the tests — it is
  // `tsc -b`, and frontend/tsconfig.test.json puts `test/` inside that build,
  // so a type error in a test file is caught by the fast compile rather than by
  // the slower jsdom run. A failing frontend test blocks a self-update just as
  // a build failure does.
  //
  // The *backend* suite is deliberately still absent: it is long-running and
  // reaches real git fixtures. That asymmetry is a cost/benefit call, not an
  // oversight — don't "fix" it by adding `npm run test --workspace backend`
  // without weighing what a multi-minute verify does to the update button.
  UPDATE_VERIFY_COMMANDS: z
    .string()
    .default(
      'npm run typecheck --workspace backend,npm run build --workspace frontend,npm run test --workspace frontend',
    ),
  // --- Artifact retention (orchestrator/retention.ts). Kill switch for the
  // *automatic* loop-close trigger only; the manual preview/prune API routes
  // work regardless, like the manual remote push route works with
  // AUTO_PUSH_ENABLED=false.
  RETENTION_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  // How many of the most recent loops to keep. A hard floor of 2 is applied
  // downstream (resolveKeepLoops), never here, so a misconfigured 0/1 is
  // visibly clamped rather than rejected at boot.
  RETENTION_KEEP_LOOPS: z.coerce.number().int().positive().default(20),
  // --- Task Scheduler (orchestrator/scheduler.ts). Kill switch for the
  // *background ticker* only — the preview/create/cancel routes work
  // regardless, like RETENTION_ENABLED gates only the automatic prune trigger.
  SCHEDULER_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  SCHEDULER_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(60000),
  // Added on top of a reset window's nominal duration to compute a scheduled
  // task's fallbackAt, which is the upper bound on the dueAt resolved at
  // creation — so it never depends on the experimental usage probe answering:
  // with no probe at all, dueAt simply *is* fallbackAt. See scheduler.ts's
  // resolveCreationDeadline and evaluateDue.
  SCHEDULER_FALLBACK_BUFFER_MS: z.coerce.number().int().nonnegative().default(900000),
  // How far past its own `dueAt` a task may still fire automatically. The poll
  // loop catches up by design — a task due while the process was restarting
  // fires seconds late on the next tick, which is the point. But a task due
  // *days* ago means the machine was off or the app was down that whole time,
  // and starting a paid Claude stage on a decision that old should be a
  // human's call, not a side effect of booting. Past this bound the task is
  // dropped with a recorded, published failure rather than fired. Measured
  // from `dueAt`, so it applies only to the deadline path — the capacity
  // signal has no "overdue since" instant to measure from.
  SCHEDULER_MAX_OVERDUE_MS: z.coerce.number().int().positive().default(86400000),
  // --- Autonomous Mode (orchestrator/autonomousMode.ts,
  // orchestrator/orchestrator.ts's triggerAutonomousReview /
  // triggerAutonomousPullRequest). Kill switch on the automatic-approval and
  // automatic-PR behavior only, exactly like SCHEDULER_ENABLED/
  // RETENTION_ENABLED/AUTO_PUSH_ENABLED — a loop can still be *marked*
  // autonomous (and a human can still toggle it) with this off; nothing fires.
  AUTONOMOUS_MODE_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
});

const parsed = envSchema.parse(process.env);

export const config = {
  anthropicApiKey: parsed.ANTHROPIC_API_KEY,
  port: parsed.PORT,
  authToken: parsed.AUTH_TOKEN,
  dataDir: path.resolve(parsed.DATA_DIR),
  maxConcurrentStageRuns: parsed.MAX_CONCURRENT_STAGE_RUNS,
  autoAdvance: parsed.AUTO_ADVANCE,
  suggestionsEnabled: parsed.SUGGESTIONS_ENABLED,
  suggestionsModel: parsed.SUGGESTIONS_MODEL,
  suggestionsMaxTurns: parsed.SUGGESTIONS_MAX_TURNS,
  bugHuntEnabled: parsed.BUG_HUNT_ENABLED,
  bugHuntModel: parsed.BUG_HUNT_MODEL,
  bugHuntMaxTurns: parsed.BUG_HUNT_MAX_TURNS,
  repoMapEnabled: parsed.REPO_MAP_ENABLED,
  repoMapMaxTurns: parsed.REPO_MAP_MAX_TURNS,
  repoMapMaxChars: parsed.REPO_MAP_MAX_CHARS,
  repoMapMaxFiles: parsed.REPO_MAP_MAX_FILES,
  usageBannerEnabled: parsed.USAGE_BANNER_ENABLED,
  usageLowUtilizationPct: parsed.USAGE_LOW_UTILIZATION_PCT,
  usageResetWindowMinutes: parsed.USAGE_RESET_WINDOW_MINUTES,
  usageCheckTtlMs: parsed.USAGE_CHECK_TTL_MS,
  usageProbeTimeoutMs: parsed.USAGE_PROBE_TIMEOUT_MS,
  usageHighUtilizationPct: parsed.USAGE_HIGH_UTILIZATION_PCT,
  usageElevatedUtilizationPct: parsed.USAGE_ELEVATED_UTILIZATION_PCT,
  usageLargeStageEstimateTokens: parsed.USAGE_LARGE_STAGE_ESTIMATE_TOKENS,
  modelCatalogEnabled: parsed.MODEL_CATALOG_ENABLED,
  modelCatalogTtlMs: parsed.MODEL_CATALOG_TTL_MS,
  modelProbeTimeoutMs: parsed.MODEL_PROBE_TIMEOUT_MS,
  gitPushTimeoutMs: parsed.GIT_PUSH_TIMEOUT_MS,
  remotePushRetryMaxRetries: parsed.REMOTE_PUSH_RETRY_MAX_RETRIES,
  remotePushRetryBaseDelayMs: parsed.REMOTE_PUSH_RETRY_BASE_DELAY_MS,
  remotePushRetryMaxDelayMs: parsed.REMOTE_PUSH_RETRY_MAX_DELAY_MS,
  autoPushEnabled: parsed.AUTO_PUSH_ENABLED,
  autoCommitEnabled: parsed.AUTO_COMMIT_ENABLED,
  workspaceGuardEnabled: parsed.WORKSPACE_GUARD_ENABLED,
  mirrorEnabled: parsed.MIRROR_ENABLED,
  mirrorRepoPath: parsed.MIRROR_REPO_PATH,
  mirrorBranch: parsed.MIRROR_BRANCH,
  mirrorTokenEnvVar: parsed.MIRROR_TOKEN_ENV_VAR,
  commitMessageMaxTurns: parsed.COMMIT_MESSAGE_MAX_TURNS,
  updateEnabled: parsed.UPDATE_ENABLED,
  updateCheckTtlMs: parsed.UPDATE_CHECK_TTL_MS,
  updateVerifyTimeoutMs: parsed.UPDATE_VERIFY_TIMEOUT_MS,
  updateVerifyCommands: parsed.UPDATE_VERIFY_COMMANDS.split(',')
    .map((c) => c.trim())
    .filter(Boolean),
  retentionEnabled: parsed.RETENTION_ENABLED,
  retentionKeepLoops: parsed.RETENTION_KEEP_LOOPS,
  schedulerEnabled: parsed.SCHEDULER_ENABLED,
  schedulerPollIntervalMs: parsed.SCHEDULER_POLL_INTERVAL_MS,
  schedulerFallbackBufferMs: parsed.SCHEDULER_FALLBACK_BUFFER_MS,
  schedulerMaxOverdueMs: parsed.SCHEDULER_MAX_OVERDUE_MS,
  autonomousModeEnabled: parsed.AUTONOMOUS_MODE_ENABLED,
} as const;

export type AppConfig = typeof config;
