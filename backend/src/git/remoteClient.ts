import path from 'node:path';
import simpleGit, { type SimpleGit } from 'simple-git';
import { config } from '../config.js';
import { currentSha, gitClient, hasCommits, isClean } from './gitClient.js';

/**
 * The subset of a project's persisted `remote` block that the git-operations
 * layer actually needs. Deliberately looser than `GitRemoteConfig` (schemas.ts)
 * so callers can verify/adopt a remote *before* it's ever written to disk.
 */
export interface RemoteTarget {
  url: string;
  remoteName?: string;
  branch?: string;
  tokenEnvVar?: string;
}

// `remoteName`/`branch` land as standalone positional argv elements (`git
// remote add <name>`, `git config branch.<b>.remote <name>`) and inside
// refspecs. `gitRemoteConfigSchema` (schemas.ts) constrains these for
// anything that goes through persistence, but `RemoteTarget` is deliberately
// looser (see its docstring) — a caller can reach `pushToRemote`/`adoptRemote`
// etc. with an unvalidated value *before* it's ever written to disk. Re-check
// here, at the point the argv is actually built, so that bypass can't smuggle
// a leading `-` (parsed by git as an option) into a git invocation.
const SAFE_REMOTE_NAME_RE = /^(?!-)[A-Za-z0-9._-]+$/;
const SAFE_BRANCH_NAME_RE = /^(?!-)[A-Za-z0-9._/-]+$/;

function assertSafeRemoteName(name: string): void {
  if (!SAFE_REMOTE_NAME_RE.test(name)) {
    throw new RemoteError(`Unsafe remote name: ${JSON.stringify(name)}`, 'unknown');
  }
}

function assertSafeBranchName(name: string): void {
  if (!SAFE_BRANCH_NAME_RE.test(name)) {
    throw new RemoteError(`Unsafe branch name: ${JSON.stringify(name)}`, 'unknown');
  }
}

export type RemoteErrorKind =
  | 'no-commits'
  | 'unreachable'
  | 'auth'
  | 'non-fast-forward'
  | 'timeout'
  | 'rate-limited'
  | 'server-error'
  | 'unknown';

/**
 * Retryable kinds are exactly the transient ones: a slow/blocked network hop,
 * an HTTP 429, or a remote-side 5xx. Everything else — including
 * `unreachable` — is treated as fatal, deliberately conservative: a broken or
 * mistyped remote URL produces error text indistinguishable from a transient
 * DNS blip, so retrying `unreachable` would mean silently burning several
 * backoff cycles on a misconfiguration that will never succeed.
 */
export function isRetryablePushError(kind: RemoteErrorKind): boolean {
  return kind === 'timeout' || kind === 'rate-limited' || kind === 'server-error';
}

/** Thrown by any remote-touching operation in this module. `message` is always scrubbed. */
export class RemoteError extends Error {
  readonly kind: RemoteErrorKind;
  constructor(message: string, kind: RemoteErrorKind = 'unknown') {
    super(message);
    this.name = 'RemoteError';
    this.kind = kind;
  }
}

/** Thrown by `validateRemoteUrl` — a caller/config mistake, not a runtime git failure. */
export class InvalidRemoteUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidRemoteUrlError';
  }
}

function extractErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Every string this module lets escape — thrown errors, log lines, returned
 * `error`/`lastPush.error` fields — must pass through here first. Masks the
 * resolved token value (if `tokenEnvVar` is set and present in the process
 * env) and any `//user:pass@` / `//user@` URL userinfo left in git's stderr.
 */
export function scrubSecrets(text: string | undefined | null, tokenEnvVar?: string): string {
  if (typeof text !== 'string') return '';
  let out = text;
  if (tokenEnvVar) {
    const token = process.env[tokenEnvVar];
    if (token) {
      out = out.split(token).join('***');
    }
  }
  out = out.replace(/:\/\/[^\s@/]+(:[^\s@/]*)?@/g, '://***@');
  return out;
}

/**
 * Exported (not module-private) so it can be unit-tested directly against
 * synthetic stderr strings. Detection order matters: `rate-limited` and
 * `server-error` must be checked BEFORE `unreachable`, because git's HTTP
 * error stderr text (e.g. "fatal: unable to access '<url>': The requested
 * URL returned error: 500") already matches the older, broader "unable to
 * access" pattern used for `unreachable` below.
 */
export function classifyGitError(rawMessage: string): RemoteErrorKind {
  const m = rawMessage.toLowerCase();
  if (
    m.includes('block timeout reached') ||
    m.includes('timed out') ||
    m.includes('timeout')
  ) {
    return 'timeout';
  }
  if (/returned error:\s*429\b/.test(m) || /rate limit/i.test(rawMessage)) {
    return 'rate-limited';
  }
  if (
    /returned error:\s*5\d{2}\b/.test(m) ||
    m.includes('internal server error') ||
    m.includes('service unavailable') ||
    m.includes('bad gateway') ||
    m.includes('gateway timeout')
  ) {
    return 'server-error';
  }
  if (
    m.includes('authentication failed') ||
    m.includes('could not read username') ||
    m.includes('could not read password') ||
    m.includes('permission denied') ||
    m.includes('403') ||
    m.includes('invalid credentials') ||
    m.includes('access denied')
  ) {
    return 'auth';
  }
  if (
    m.includes('non-fast-forward') ||
    m.includes('fetch first') ||
    (m.includes('rejected') && (m.includes('behind') || m.includes('non-fast-forward')))
  ) {
    return 'non-fast-forward';
  }
  if (
    m.includes('could not resolve host') ||
    m.includes('could not read from remote repository') ||
    m.includes('does not appear to be a git repository') ||
    m.includes('unable to access') ||
    m.includes('connection refused') ||
    m.includes('no route to host') ||
    m.includes('repository not found')
  ) {
    return 'unreachable';
  }
  if (
    m.includes('src refspec') ||
    m.includes("doesn't have any commits yet") ||
    m.includes('does not have any commits yet')
  ) {
    return 'no-commits';
  }
  return 'unknown';
}

// Env vars simple-git's argv-parser treats as "vulnerable" overrides (it scans
// whatever we pass to `.env()`, not just what we explicitly set) — stripped
// from the ambient environment before we build our own, rather than trusting
// whatever the host process happened to inherit. `GIT_ASKPASS`/`SSH_ASKPASS`/
// `GIT_SSH_COMMAND` are the three we deliberately set ourselves below, so
// those three are the only ones re-enabled via `unsafe`.
const STRIPPED_ENV_KEYS = [
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'GIT_CONFIG_GLOBAL',
  'GIT_CONFIG_SYSTEM',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG',
  'GIT_EXEC_PATH',
  'GIT_EXTERNAL_DIFF',
  'GIT_PAGER',
  'PAGER',
  'GIT_PROXY_COMMAND',
  'GIT_TEMPLATE_DIR',
  'GIT_SEQUENCE_EDITOR',
  'GIT_EDITOR',
  'EDITOR',
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  'PREFIX',
];

/**
 * A `simple-git` instance hardened for any command that may touch the
 * network. `GIT_TERMINAL_PROMPT=0` plus an empty `credential.helper` stop git
 * from ever blocking on an interactive prompt; `timeout.block` is a backstop
 * for one shape of hang (the child produces *no output* for that long) but
 * NOT an overall wall-clock bound — a remote trickling output slowly can
 * still run past `config.gitPushTimeoutMs` indefinitely. Callers that need a
 * true wall-clock cap pass `signal` (see `withHardTimeout`, below), which is
 * wired into simple-git's own `abort` plugin so an expiry actually kills the
 * spawned child (`SIGINT`), not just detaches from it.
 */
export function remoteGit(cwd: string, tokenEnvVar?: string, signal?: AbortSignal): SimpleGit {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of STRIPPED_ENV_KEYS) delete env[key];
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_ASKPASS = 'true';
  env.SSH_ASKPASS = 'true';
  env.SSH_ASKPASS_REQUIRE = 'never';
  env.GIT_SSH_COMMAND = 'ssh -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=accept-new';

  const git = simpleGit({
    baseDir: cwd,
    timeout: { block: config.gitPushTimeoutMs },
    ...(signal ? { abort: signal } : {}),
    config: ['credential.helper='],
    // simple-git's argv-parser flags `-c credential.helper=...` (and the
    // GIT_ASKPASS/SSH_ASKPASS/GIT_SSH_COMMAND env vars above) as "vulnerable"
    // overrides by default — normally how a malicious caller would redirect
    // credentials to their own script — and throws unless explicitly allowed.
    // We only ever set these to the safe/no-op literal values above, never to
    // anything templated from `cfg.url`/`tokenEnvVar`/`remoteName` or other
    // caller/user input, so there is nothing for a malicious value to hijack
    // here — reviewed and intentionally left as-is.
    unsafe: {
      allowUnsafeCredentialHelper: true,
      allowUnsafeAskPass: true,
      allowUnsafeSshCommand: true,
    },
  });
  return git.env(env);
}

/**
 * Runs a single network-touching git invocation under a true wall-clock
 * timeout, independent of `timeout.block` above (see its docstring for why
 * that alone is insufficient). `run` receives the `AbortSignal` to hand to
 * `remoteGit(...)` so an expiry kills the underlying child process via
 * simple-git's `abort` plugin rather than merely abandoning a promise. We
 * `await` the very promise being timed (no separate racing promise), so
 * there is never a second, un-awaited promise left to reject unhandled.
 */
async function withHardTimeout<T>(run: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, ms);
  try {
    return await run(controller.signal);
  } catch (err) {
    if (timedOut) {
      throw new RemoteError(
        `Remote git operation exceeded the ${ms}ms wall-clock timeout and was aborted.`,
        'timeout',
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

const SCP_STYLE_RE = /^[\w.-]+@[\w.-]+:.+$/;
const HTTP_URL_RE = /^https?:\/\//i;
// Matches the authority component's userinfo separator, including the
// pathological *empty*-userinfo case (`https://@host/...`) that a plain
// `parsed.username || parsed.password` check on a `URL` misses entirely.
const AUTHORITY_USERINFO_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/]*@/;

// Heuristic, NOT exhaustive: catches the common ways a credential ends up
// somewhere in the URL string *other* than the userinfo slot (which is
// checked separately, below). A determined caller could still smuggle a
// token past this — it's a speed bump against accidental misuse, not a
// security boundary on its own.
const SUSPICIOUS_QUERY_PARAM_RE = /[?&](access_token|api_key|token|pat)=/i;
const SUSPICIOUS_TOKEN_PREFIXES = ['ghp_', 'github_pat_', 'gho_', 'glpat-'];

/**
 * Heuristic (see module-level comment above) rejection of a credential
 * smuggled somewhere other than the URL's userinfo — most commonly a
 * `?token=`/`?access_token=`/`?pat=`/`?api_key=` query parameter, or a
 * recognisable provider PAT prefix embedded anywhere in the string. Without
 * this, such a URL parses as "clean" (no userinfo) yet still carries a live
 * credential straight into project.json AND `.git/config`.
 */
function rejectIfLooksLikeEmbeddedToken(trimmed: string): void {
  if (SUSPICIOUS_QUERY_PARAM_RE.test(trimmed)) {
    throw new InvalidRemoteUrlError(
      'Remote URL must not carry a credential in a query parameter (token/access_token/pat/api_key) — configure tokenEnvVar instead.',
    );
  }
  if (SUSPICIOUS_TOKEN_PREFIXES.some((prefix) => trimmed.includes(prefix))) {
    throw new InvalidRemoteUrlError(
      'Remote URL appears to embed a personal access token — configure tokenEnvVar instead.',
    );
  }
}

/**
 * Accepts https://, ssh://, scp-style (`git@host:owner/repo.git`), file://,
 * and absolute filesystem paths (the local-bare-repo shape used in tests).
 * Rejects any URL embedding a password, rejects a bare (or empty) userinfo
 * component for https/http (the common `https://<token>@host/...`
 * anti-pattern — tokens belong in `tokenEnvVar`, never the URL), rejects
 * `http://` once a token is configured (cleartext), rejects a `tokenEnvVar`
 * paired with a non-http(s) URL (the token could never be used there), and
 * heuristically rejects a token smuggled into a query parameter or a
 * recognisable PAT prefix anywhere in the string — see
 * `rejectIfLooksLikeEmbeddedToken`, which is a best-effort speed bump, not
 * an exhaustive scanner.
 */
export function validateRemoteUrl(url: string, opts: { tokenEnvVar?: string } = {}): void {
  const trimmed = (url ?? '').trim();
  if (!trimmed) {
    throw new InvalidRemoteUrlError('Remote URL is required.');
  }
  // Defense in depth against argument injection: the URL is passed to git as a
  // standalone positional argv element (`ls-remote <url> ...`, `push <url>
  // <refspec>`), so anything git could read as an option — `--upload-pack=`,
  // say — must never get that far. The scheme/absolute-path checks below
  // already reject every such string today; this makes it explicit rather than
  // an emergent property of them, matching how SAFE_REMOTE_NAME_RE /
  // SAFE_BRANCH_NAME_RE treat a leading `-`.
  if (trimmed.startsWith('-')) {
    throw new InvalidRemoteUrlError('Remote URL must not start with "-".');
  }

  rejectIfLooksLikeEmbeddedToken(trimmed);

  const isHttp = HTTP_URL_RE.test(trimmed);
  if (opts.tokenEnvVar && !isHttp) {
    throw new InvalidRemoteUrlError(
      'tokenEnvVar requires an https:// (or http://) remote URL — it can never be used against ssh/scp/file/path remotes. Remove tokenEnvVar or use an https:// URL.',
    );
  }

  if (SCP_STYLE_RE.test(trimmed) && !trimmed.includes('://')) {
    // scp-style embeds a *host login user* (conventionally `git@`), not an
    // HTTPS credential — nothing to reject or scrub here.
    return;
  }

  if (trimmed.startsWith('file://') || path.isAbsolute(trimmed)) {
    return;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new InvalidRemoteUrlError(`Unrecognised remote URL: ${scrubSecrets(trimmed, opts.tokenEnvVar)}`);
  }

  if (!['https:', 'http:', 'ssh:'].includes(parsed.protocol)) {
    throw new InvalidRemoteUrlError(`Unsupported remote URL scheme: ${parsed.protocol}`);
  }

  const hasUserinfo = AUTHORITY_USERINFO_RE.test(trimmed);
  if (parsed.protocol === 'ssh:') {
    // ssh:// URLs legitimately carry a login user (`ssh://git@host/...`); a
    // password component, or an "@" with no username at all, never does.
    if (parsed.password || (hasUserinfo && !parsed.username)) {
      throw new InvalidRemoteUrlError(
        'Remote URL must not embed credentials (user:pass@host) — configure tokenEnvVar instead.',
      );
    }
  } else if (hasUserinfo) {
    throw new InvalidRemoteUrlError(
      'Remote URL must not embed credentials (user:pass@host, or a bare token@host) — configure tokenEnvVar instead.',
    );
  }

  if (parsed.protocol === 'http:' && opts.tokenEnvVar) {
    throw new InvalidRemoteUrlError(
      'A token-authenticated remote requires https:// — http:// would send the token in cleartext.',
    );
  }
}

function needsCredentialedTarget(cfg: RemoteTarget): boolean {
  return Boolean(cfg.tokenEnvVar) && /^https?:\/\//i.test(cfg.url);
}

/**
 * Builds a one-shot `https://<token>@host/...` URL held only in memory for a
 * single git invocation. Never written to `.git/config` — see `pushToRemote`
 * for how upstream tracking is set without ever passing this to `--set-upstream`.
 */
function buildCredentialedUrl(url: string, tokenEnvVar: string): string {
  const token = process.env[tokenEnvVar];
  if (!token) {
    throw new RemoteError(
      `Environment variable ${tokenEnvVar} is not set — cannot authenticate to remote.`,
      'auth',
    );
  }
  const u = new URL(url);
  u.username = token;
  u.password = '';
  return u.toString();
}

function resolveTarget(remoteName: string, cfg: RemoteTarget): string {
  return needsCredentialedTarget(cfg) ? buildCredentialedUrl(cfg.url, cfg.tokenEnvVar as string) : remoteName;
}

/**
 * Runs one network-touching git invocation against `cfg`'s remote, with the
 * credentialed URL built in memory when a token applies, under the same
 * wall-clock timeout every other remote call here uses. `buildArgs` receives
 * the resolved target so the caller can place it wherever its argv needs it.
 *
 * Exists so callers outside this module (orchestrator/mirrorSync.ts) can reach
 * a remote without rebuilding credential handling themselves — that logic must
 * live in exactly one place, and this is it. Errors are classified and scrubbed
 * exactly as `pushToRemote` does.
 */
export async function runRemoteGit(
  cwd: string,
  cfg: RemoteTarget,
  buildArgs: (target: string) => string[],
): Promise<string> {
  validateRemoteUrl(cfg.url, { tokenEnvVar: cfg.tokenEnvVar });
  const target = needsCredentialedTarget(cfg) ? buildCredentialedUrl(cfg.url, cfg.tokenEnvVar as string) : cfg.url;
  try {
    return await withHardTimeout(
      (signal) => remoteGit(cwd, cfg.tokenEnvVar, signal).raw(buildArgs(target)),
      config.gitPushTimeoutMs,
    );
  } catch (err) {
    if (err instanceof RemoteError) throw err; // already classified (wall-clock timeout)
    const rawMessage = extractErrorMessage(err);
    throw new RemoteError(scrubSecrets(rawMessage, cfg.tokenEnvVar), classifyGitError(rawMessage));
  }
}

/** `rev-parse --abbrev-ref HEAD`; `undefined` for an unborn HEAD (no commits yet). */
export async function currentBranch(cwd: string): Promise<string | undefined> {
  try {
    const out = await gitClient(cwd).raw(['rev-parse', '--abbrev-ref', 'HEAD']);
    const branch = out.trim();
    return branch && branch !== 'HEAD' ? branch : undefined;
  } catch {
    return undefined;
  }
}

export async function listRemotes(cwd: string): Promise<Array<{ name: string; url: string }>> {
  const remotes = await gitClient(cwd).getRemotes(true);
  return remotes.map((r) => ({ name: r.name, url: r.refs?.fetch || r.refs?.push || '' }));
}

/** Idempotent: `remote add` if `name` is absent, else `remote set-url`. */
export async function setRemoteUrl(cwd: string, name: string, url: string): Promise<void> {
  assertSafeRemoteName(name);
  const git = gitClient(cwd);
  const remotes = await git.getRemotes(false);
  if (remotes.some((r) => r.name === name)) {
    await git.remote(['set-url', name, url]);
  } else {
    await git.addRemote(name, url);
  }
}

export async function removeRemote(cwd: string, name: string): Promise<void> {
  assertSafeRemoteName(name);
  try {
    await gitClient(cwd).removeRemote(name);
  } catch (err) {
    const message = extractErrorMessage(err);
    if (!/no such remote/i.test(message)) throw err;
  }
}

export interface VerifyRemoteResult {
  reachable: boolean;
  hasCommits: boolean;
  /**
   * The remote's own default branch (its `HEAD` symref), when it advertises
   * one — `master` for an older repo, whatever the host chose for a new empty
   * one. Callers use it instead of blindly assuming `main`; see the branch
   * resolution in api/routes/remote.ts and api/routes/projects.ts.
   */
  defaultBranch?: string;
  error?: string;
}

// `git ls-remote --symref <url> HEAD 'refs/heads/*'` prints the HEAD symref
// line first (`ref: refs/heads/<branch>\tHEAD`), then one `<sha>\t<ref>` line
// per matching ref. The explicit patterns keep the advertisement small —
// without them GitHub also lists every `refs/pull/*`, which is thousands of
// lines on a busy repo.
const SYMREF_HEAD_RE = /^ref:\s+refs\/heads\/(\S+)\s+HEAD$/m;
const HAS_BRANCH_REF_RE = /(^|\n)[0-9a-f]{4,}\s+refs\/heads\//;

/** `git ls-remote` against the (possibly credentialed) URL — no local remote config required. */
export async function verifyRemote(cwd: string, cfg: RemoteTarget): Promise<VerifyRemoteResult> {
  validateRemoteUrl(cfg.url, { tokenEnvVar: cfg.tokenEnvVar });
  const target = needsCredentialedTarget(cfg) ? buildCredentialedUrl(cfg.url, cfg.tokenEnvVar as string) : cfg.url;
  try {
    const raw = await withHardTimeout(
      (signal) => remoteGit(cwd, cfg.tokenEnvVar, signal).listRemote(['--symref', target, 'HEAD', 'refs/heads/*']),
      config.gitPushTimeoutMs,
    );
    const defaultBranch = SYMREF_HEAD_RE.exec(raw ?? '')?.[1];
    return {
      reachable: true,
      // Only `<sha>\trefs/heads/...` lines count: the symref line above is
      // advertised even by a repo with no commits at all.
      hasCommits: HAS_BRANCH_REF_RE.test(raw ?? ''),
      ...(defaultBranch && SAFE_BRANCH_NAME_RE.test(defaultBranch) ? { defaultBranch } : {}),
    };
  } catch (err) {
    return {
      reachable: false,
      hasCommits: false,
      error: scrubSecrets(extractErrorMessage(err), cfg.tokenEnvVar),
    };
  }
}

export interface PushResult {
  pushed: boolean;
  sha: string;
  branch: string;
  alreadyUpToDate: boolean;
}

/**
 * Pushes `HEAD:refs/heads/<branch>`. When a token is in play, the push target
 * is the in-memory credentialed URL, never the remote name — but upstream
 * tracking is still recorded against the *named* remote (whose stored URL is
 * always credential-free), by writing `branch.<local>.remote/.merge`
 * ourselves instead of passing `--set-upstream` (which would otherwise bake
 * the credentialed URL straight into `.git/config`).
 */
export async function pushToRemote(
  cwd: string,
  cfg: RemoteTarget,
  opts: { force?: boolean } = {},
): Promise<PushResult> {
  validateRemoteUrl(cfg.url, { tokenEnvVar: cfg.tokenEnvVar });
  if (!(await hasCommits(cwd))) {
    throw new RemoteError('Nothing to push: the local repository has no commits yet.', 'no-commits');
  }

  const remoteName = cfg.remoteName ?? 'origin';
  const branch = cfg.branch ?? 'main';
  assertSafeRemoteName(remoteName);
  assertSafeBranchName(branch);
  const sha = await currentSha(cwd);

  // Keep the named remote's stored URL in sync (and credential-free) regardless
  // of which target the push itself uses.
  await setRemoteUrl(cwd, remoteName, cfg.url);

  const target = resolveTarget(remoteName, cfg);

  const args = ['push', '--porcelain'];
  if (opts.force) args.push('--force');
  args.push(target, `HEAD:refs/heads/${branch}`);

  let output: string;
  try {
    output = await withHardTimeout(
      (signal) => remoteGit(cwd, cfg.tokenEnvVar, signal).raw(args),
      config.gitPushTimeoutMs,
    );
  } catch (err) {
    if (err instanceof RemoteError) throw err; // already classified (wall-clock timeout)
    const rawMessage = extractErrorMessage(err);
    throw new RemoteError(scrubSecrets(rawMessage, cfg.tokenEnvVar), classifyGitError(rawMessage));
  }

  const localBranch = await currentBranch(cwd);
  if (localBranch) {
    const local = gitClient(cwd);
    await local.raw(['config', `branch.${localBranch}.remote`, remoteName]);
    await local.raw(['config', `branch.${localBranch}.merge`, `refs/heads/${branch}`]);
  }

  const alreadyUpToDate = /(^|\n)=\t/.test(output ?? '');
  return { pushed: !alreadyUpToDate, sha, branch, alreadyUpToDate };
}

export interface RemoteStatusResult {
  branch: string;
  headSha: string | undefined;
  ahead: number | null;
  behind: number | null;
  dirty: boolean;
  hasUpstreamRef: boolean;
  fetchError?: string;
}

/**
 * Local-only by default (no network call): compares HEAD against whatever
 * `refs/remotes/<name>/<branch>` already exists locally, tolerating its
 * absence (never fetched, or remote is unreachable). Pass `{ fetch: true }`
 * to refresh that ref first.
 */
export async function remoteStatus(
  cwd: string,
  cfg: RemoteTarget,
  opts: { fetch?: boolean } = {},
): Promise<RemoteStatusResult> {
  const remoteName = cfg.remoteName ?? 'origin';
  const branch = cfg.branch ?? 'main';
  assertSafeRemoteName(remoteName);
  assertSafeBranchName(branch);

  let fetchError: string | undefined;
  if (opts.fetch) {
    try {
      validateRemoteUrl(cfg.url, { tokenEnvVar: cfg.tokenEnvVar });
      const target = needsCredentialedTarget(cfg)
        ? buildCredentialedUrl(cfg.url, cfg.tokenEnvVar as string)
        : cfg.url;
      // Write straight into the tracking ref via an explicit refspec so this
      // works even when no remote named `remoteName` is configured locally.
      await withHardTimeout(
        (signal) =>
          remoteGit(cwd, cfg.tokenEnvVar, signal).raw([
            'fetch',
            target,
            `+refs/heads/${branch}:refs/remotes/${remoteName}/${branch}`,
          ]),
        config.gitPushTimeoutMs,
      );
    } catch (err) {
      fetchError = scrubSecrets(extractErrorMessage(err), cfg.tokenEnvVar);
    }
  }

  const headSha = await currentSha(cwd).catch(() => undefined);
  let ahead: number | null = null;
  let behind: number | null = null;
  let hasUpstreamRef = false;
  if (headSha) {
    try {
      const raw = await gitClient(cwd).raw([
        'rev-list',
        '--left-right',
        '--count',
        `HEAD...refs/remotes/${remoteName}/${branch}`,
      ]);
      const [aheadStr, behindStr] = raw.trim().split(/\s+/);
      ahead = Number(aheadStr) || 0;
      behind = Number(behindStr) || 0;
      hasUpstreamRef = true;
    } catch {
      hasUpstreamRef = false;
    }
  }

  const dirty = !(await isClean(cwd));
  return {
    branch,
    headSha,
    ahead,
    behind,
    dirty,
    hasUpstreamRef,
    ...(fetchError ? { fetchError } : {}),
  };
}

/**
 * Empty-project-only bootstrap: attach a remote that already has history and
 * adopt it as the local branch, instead of pushing an unrelated empty repo at
 * it. Guarded on `hasCommits(cwd) === false` — anything else throws.
 */
export async function adoptRemote(cwd: string, cfg: RemoteTarget): Promise<void> {
  validateRemoteUrl(cfg.url, { tokenEnvVar: cfg.tokenEnvVar });
  if (await hasCommits(cwd)) {
    throw new RemoteError(
      'adoptRemote requires an empty local repository — this project already has commits.',
      'no-commits',
    );
  }

  const remoteName = cfg.remoteName ?? 'origin';
  const branch = cfg.branch ?? 'main';
  assertSafeRemoteName(remoteName);
  assertSafeBranchName(branch);
  await setRemoteUrl(cwd, remoteName, cfg.url);

  const target = resolveTarget(remoteName, cfg);
  try {
    await withHardTimeout(
      (signal) =>
        remoteGit(cwd, cfg.tokenEnvVar, signal).raw([
          'fetch',
          target,
          `+refs/heads/${branch}:refs/remotes/${remoteName}/${branch}`,
        ]),
      config.gitPushTimeoutMs,
    );
    // Local-only, not network-bound — no hard timeout needed.
    await remoteGit(cwd, cfg.tokenEnvVar).raw(['checkout', '-b', branch, `${remoteName}/${branch}`]);
  } catch (err) {
    if (err instanceof RemoteError) throw err; // already classified (wall-clock timeout)
    const rawMessage = extractErrorMessage(err);
    throw new RemoteError(scrubSecrets(rawMessage, cfg.tokenEnvVar), classifyGitError(rawMessage));
  }
}
