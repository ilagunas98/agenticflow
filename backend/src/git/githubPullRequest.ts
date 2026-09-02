/**
 * Thin, credential-safe wrapper over the GitHub REST "pulls" API — the first
 * HTTPS JSON API call in this codebase, as opposed to the git-protocol
 * operations in remoteClient.ts. Shaped like update/updateChecker.ts: no
 * `config` read, explicit options (including an injectable `fetchImpl` so
 * tests never make a real network call), and it never throws for an ordinary
 * API failure — a bad token, a missing repo, a rate limit, or a network
 * error all resolve to `{ ok: false, error }`, mirroring `verifyRemote`'s
 * `reachable: false` shape, so a caller can always fall back gracefully.
 *
 * The token is only ever read from the caller-supplied `token` field (itself
 * resolved from a `tokenEnvVar` by the caller) and is never included in any
 * returned error string or logged — see `Authorization` header usage below,
 * the only place it is used.
 */

export interface GithubRepoRef {
  owner: string;
  repo: string;
}

// https://github.com/OWNER/REPO(.git)?(/)? — case-insensitive host, optional
// trailing slash and/or `.git` suffix.
const HTTPS_RE = /^https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i;
// git@github.com:OWNER/REPO.git — the conventional scp-style shape.
const SCP_RE = /^git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?\/?$/i;
// ssh://git@github.com/OWNER/REPO.git
const SSH_RE = /^ssh:\/\/git@github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i;

/**
 * Parses a GitHub remote URL into `{owner, repo}`. Returns `undefined` for
 * any shape it doesn't recognise (including non-GitHub hosts) — never throws.
 */
export function parseGithubRepo(url: string): GithubRepoRef | undefined {
  const trimmed = (url ?? '').trim();
  if (!trimmed) return undefined;
  for (const re of [HTTPS_RE, SCP_RE, SSH_RE]) {
    const match = re.exec(trimmed);
    if (match && match[1] && match[2]) {
      return { owner: match[1], repo: match[2] };
    }
  }
  return undefined;
}

export interface OpenOrFindPullRequestOptions {
  owner: string;
  repo: string;
  token: string;
  head: string;
  base: string;
  title: string;
  body: string;
  fetchImpl?: typeof fetch;
}

export type PullRequestResult =
  | { ok: true; url: string; number: number }
  | { ok: false; error: string };

function authHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
}

/** Best-effort, size-capped read of a non-2xx response body for the error message. */
async function safeErrorDetail(res: Response): Promise<string> {
  try {
    const text = await res.text();
    return text.trim().slice(0, 500) || res.statusText;
  } catch {
    return res.statusText;
  }
}

interface GithubPullResponse {
  html_url?: string;
  number?: number;
}

async function findExistingPullRequest(opts: {
  owner: string;
  repo: string;
  token: string;
  head: string;
  base: string;
  fetchImpl: typeof fetch;
}): Promise<PullRequestResult> {
  try {
    const query = new URLSearchParams({
      head: `${opts.owner}:${opts.head}`,
      base: opts.base,
      state: 'open',
    });
    const res = await opts.fetchImpl(
      `https://api.github.com/repos/${opts.owner}/${opts.repo}/pulls?${query.toString()}`,
      { method: 'GET', headers: authHeaders(opts.token) },
    );
    if (!res.ok) {
      const detail = await safeErrorDetail(res);
      return { ok: false, error: `GitHub pull request lookup failed (${res.status}): ${detail}` };
    }
    const list = (await res.json()) as GithubPullResponse[];
    const match = Array.isArray(list) ? list[0] : undefined;
    if (match && typeof match.html_url === 'string' && typeof match.number === 'number') {
      return { ok: true, url: match.html_url, number: match.number };
    }
    return {
      ok: false,
      error: 'GitHub reported the pull request already exists, but it could not be found via the list API.',
    };
  } catch (err) {
    return {
      ok: false,
      error: `GitHub pull request lookup failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Opens a pull request for `head` -> `base`, or — if one already exists
 * (GitHub reports this as a 422 on create) — finds and returns it instead.
 * This is what makes a retried loop-close idempotent: a retry after a
 * partial failure (e.g. the push succeeded but the process died before the
 * PR call returned) opens nothing new and just resolves the existing PR.
 *
 * Never throws for an ordinary API failure; always resolves to the
 * `{ok:false, error}` shape instead. `fetchImpl` defaults to
 * `globalThis.fetch` and is only ever called through this indirection so
 * tests can inject a stub without a real network call.
 */
export async function openOrFindPullRequest(
  opts: OpenOrFindPullRequestOptions,
): Promise<PullRequestResult> {
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const { owner, repo, token, head, base, title, body } = opts;
  try {
    const res = await fetchImpl(`https://api.github.com/repos/${owner}/${repo}/pulls`, {
      method: 'POST',
      headers: { ...authHeaders(token), 'Content-Type': 'application/json' },
      body: JSON.stringify({ title, head, base, body }),
    });

    if (res.ok) {
      const json = (await res.json()) as GithubPullResponse;
      if (typeof json.html_url === 'string' && typeof json.number === 'number') {
        return { ok: true, url: json.html_url, number: json.number };
      }
      return { ok: false, error: 'GitHub returned a pull request response missing html_url/number.' };
    }

    if (res.status === 422) {
      // GitHub's 422 on create most commonly means "a pull request already
      // exists for this head/base" — fall back to finding it, which is what
      // makes a retried loop-close idempotent rather than a hard failure.
      return await findExistingPullRequest({ owner, repo, token, head, base, fetchImpl });
    }

    const detail = await safeErrorDetail(res);
    return { ok: false, error: `GitHub pull request creation failed (${res.status}): ${detail}` };
  } catch (err) {
    return {
      ok: false,
      error: `GitHub pull request creation failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
