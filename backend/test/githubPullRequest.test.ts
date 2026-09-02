import { describe, expect, it } from 'vitest';
import { openOrFindPullRequest, parseGithubRepo } from '../src/git/githubPullRequest.js';

// Unit-level suite over git/githubPullRequest.ts. Never touches the network:
// openOrFindPullRequest always takes an injected fetchImpl stub, exactly like
// update/updateChecker.ts's offline-testable shape.

function jsonResponse(status: number, body: unknown, statusText = ''): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function textResponse(status: number, text: string, statusText = ''): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    json: async () => JSON.parse(text),
    text: async () => text,
  } as unknown as Response;
}

describe('parseGithubRepo', () => {
  it('parses an https URL', () => {
    expect(parseGithubRepo('https://github.com/acme/widgets')).toEqual({ owner: 'acme', repo: 'widgets' });
  });

  it('parses an https URL with a .git suffix', () => {
    expect(parseGithubRepo('https://github.com/acme/widgets.git')).toEqual({ owner: 'acme', repo: 'widgets' });
  });

  it('parses an https URL with a trailing slash', () => {
    expect(parseGithubRepo('https://github.com/acme/widgets/')).toEqual({ owner: 'acme', repo: 'widgets' });
  });

  it('parses an scp-style git@ URL', () => {
    expect(parseGithubRepo('git@github.com:acme/widgets.git')).toEqual({ owner: 'acme', repo: 'widgets' });
  });

  it('parses an ssh:// URL', () => {
    expect(parseGithubRepo('ssh://git@github.com/acme/widgets.git')).toEqual({ owner: 'acme', repo: 'widgets' });
  });

  it('returns undefined for a non-GitHub host', () => {
    expect(parseGithubRepo('https://gitlab.com/acme/widgets.git')).toBeUndefined();
  });

  it('returns undefined for an unrecognised shape', () => {
    expect(parseGithubRepo('not a url at all')).toBeUndefined();
  });

  it('returns undefined for an empty string, never throws', () => {
    expect(parseGithubRepo('')).toBeUndefined();
  });
});

describe('openOrFindPullRequest', () => {
  const baseOpts = {
    owner: 'acme',
    repo: 'widgets',
    token: 'super-secret-token',
    head: 'autonomous/loop-0007',
    base: 'main',
    title: 'Autonomous: add widgets',
    body: 'Opened by loop-0007.',
  };

  it('returns ok:true with url/number on a successful create', async () => {
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      capturedUrl = url;
      capturedInit = init;
      return jsonResponse(201, { html_url: 'https://github.com/acme/widgets/pull/5', number: 5 });
    }) as typeof fetch;

    const result = await openOrFindPullRequest({ ...baseOpts, fetchImpl });

    expect(result).toEqual({ ok: true, url: 'https://github.com/acme/widgets/pull/5', number: 5 });
    expect(capturedUrl).toBe('https://api.github.com/repos/acme/widgets/pulls');
    expect(capturedInit?.method).toBe('POST');
    const headers = capturedInit?.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer super-secret-token');
    expect(headers.Accept).toBe('application/vnd.github+json');
    expect(headers['X-GitHub-Api-Version']).toBe('2022-11-28');
    const body = JSON.parse(capturedInit?.body as string);
    expect(body).toEqual({
      title: baseOpts.title,
      head: baseOpts.head,
      base: baseOpts.base,
      body: baseOpts.body,
    });
  });

  it('falls back to GET /pulls?head=...&base=... on a 422 and returns the existing PR', async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => {
      calls.push(url);
      if (calls.length === 1) {
        return textResponse(422, 'A pull request already exists for acme:autonomous/loop-0007.');
      }
      return jsonResponse(200, [{ html_url: 'https://github.com/acme/widgets/pull/9', number: 9 }]);
    }) as typeof fetch;

    const result = await openOrFindPullRequest({ ...baseOpts, fetchImpl });

    expect(result).toEqual({ ok: true, url: 'https://github.com/acme/widgets/pull/9', number: 9 });
    expect(calls).toHaveLength(2);
    expect(calls[0]).toBe('https://api.github.com/repos/acme/widgets/pulls');
    expect(calls[1]).toContain('https://api.github.com/repos/acme/widgets/pulls?');
    expect(calls[1]).toContain('head=acme%3Aautonomous%2Floop-0007');
    expect(calls[1]).toContain('base=main');
    expect(calls[1]).toContain('state=open');
  });

  it('returns ok:false when the 422 fallback lookup finds nothing', async () => {
    const fetchImpl = (async (url: string) => {
      if (url.endsWith('/pulls')) {
        return textResponse(422, 'unprocessable');
      }
      return jsonResponse(200, []);
    }) as typeof fetch;

    const result = await openOrFindPullRequest({ ...baseOpts, fetchImpl });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('could not be found');
    }
  });

  it('returns ok:false (never throws) on a non-422 API failure, without leaking the token', async () => {
    const fetchImpl = (async () => textResponse(401, 'Bad credentials')) as typeof fetch;

    const result = await openOrFindPullRequest({ ...baseOpts, fetchImpl });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('401');
      expect(result.error).not.toContain(baseOpts.token);
    }
  });

  it('returns ok:false (never throws) when fetchImpl itself rejects', async () => {
    const fetchImpl = (async () => {
      throw new Error('getaddrinfo ENOTFOUND api.github.com');
    }) as typeof fetch;

    const result = await openOrFindPullRequest({ ...baseOpts, fetchImpl });

    expect(result).toEqual({
      ok: false,
      error: 'GitHub pull request creation failed: getaddrinfo ENOTFOUND api.github.com',
    });
  });

  it('defaults fetchImpl to globalThis.fetch when not provided (still never throws for a network failure)', async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error('network unreachable');
    }) as typeof fetch;
    try {
      const result = await openOrFindPullRequest(baseOpts);
      expect(result.ok).toBe(false);
    } finally {
      globalThis.fetch = original;
    }
  });
});
