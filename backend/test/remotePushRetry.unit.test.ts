import { describe, expect, it } from 'vitest';
import {
  classifyGitError,
  isRetryablePushError,
  type RemoteErrorKind,
} from '../src/git/remoteClient.js';
import { computeBackoffDelayMs } from '../src/orchestrator/remoteSync.js';

/**
 * Unit coverage for loop-0007's auto-push retry/backoff feature:
 * `classifyGitError` (now exported from git/remoteClient.ts),
 * `isRetryablePushError`, and `computeBackoffDelayMs`
 * (orchestrator/remoteSync.ts). Pure/offline — no git process, no bare repo.
 */
describe('classifyGitError', () => {
  const cases: Array<{ label: string; stderr: string; expected: RemoteErrorKind }> = [
    // --- timeout: checked first, so it must win even against text that would
    // otherwise also match a later pattern.
    {
      label: 'wall-clock hard-timeout message from withHardTimeout',
      stderr: 'Remote git operation exceeded the 30000ms wall-clock timeout and was aborted.',
      expected: 'timeout',
    },
    {
      label: 'simple-git timeout.block message',
      stderr: 'errno: undefined, code: undefined, syscall: undefined -- block timeout reached',
      expected: 'timeout',
    },
    {
      label: 'generic "timed out"',
      stderr: 'ssh: connect to host example.invalid port 22: Connection timed out',
      expected: 'timeout',
    },

    // --- rate-limited (429): must win over the broader `unreachable` "unable
    // to access" pattern that the same stderr line also contains.
    {
      label: 'HTTP 429 embedded in the "unable to access" stderr shape',
      stderr:
        "fatal: unable to access 'https://example.invalid/owner/repo.git/': The requested URL returned error: 429",
      expected: 'rate-limited',
    },
    {
      label: 'textual rate limit message, no numeric code',
      stderr: 'fatal: unable to access repo: API rate limit exceeded for installation.',
      expected: 'rate-limited',
    },

    // --- server-error (5xx): must win over `unreachable` for the same reason.
    {
      label: 'HTTP 500 embedded in the "unable to access" stderr shape',
      stderr:
        "fatal: unable to access 'https://example.invalid/owner/repo.git/': The requested URL returned error: 500",
      expected: 'server-error',
    },
    {
      label: 'HTTP 503 embedded in the "unable to access" stderr shape',
      stderr:
        "fatal: unable to access 'https://example.invalid/owner/repo.git/': The requested URL returned error: 503",
      expected: 'server-error',
    },
    {
      label: 'textual Internal Server Error, no numeric code',
      stderr: "fatal: unable to access 'https://example.invalid/owner/repo.git/': Internal Server Error",
      expected: 'server-error',
    },
    {
      label: 'textual Service Unavailable',
      stderr: 'remote: Service Unavailable',
      expected: 'server-error',
    },
    {
      label: 'textual Bad Gateway',
      stderr: 'remote: 502 Bad Gateway',
      expected: 'server-error',
    },
    // NOTE: "Gateway Timeout" text is classified 'timeout', not 'server-error',
    // even though `classifyGitError`'s server-error branch explicitly lists
    // `m.includes('gateway timeout')` as one of its patterns. That branch is
    // unreachable dead code: the earlier, blanket `m.includes('timeout')`
    // check (in the `timeout` branch, which runs first) already matches any
    // string containing the substring "timeout" — including "gateway
    // timeout" — so control never reaches the server-error check for this
    // case. Functionally harmless for retryability (`timeout` is retryable
    // too), but the classification itself does not match what the
    // server-error pattern list implies. See this suite's final report for
    // the precise repro; documenting the ACTUAL behavior here rather than
    // the apparently-intended one.
    {
      label: 'textual Gateway Timeout is actually classified "timeout" (dead server-error pattern — see note above)',
      stderr: 'remote: 504 Gateway Timeout',
      expected: 'timeout',
    },

    // --- auth
    {
      label: 'authentication failed',
      stderr: "fatal: Authentication failed for 'https://example.invalid/owner/repo.git/'",
      expected: 'auth',
    },
    {
      label: 'could not read username',
      stderr: 'fatal: could not read Username for \'https://example.invalid\': terminal prompts disabled',
      expected: 'auth',
    },
    {
      label: 'HTTP 403',
      stderr: "fatal: unable to access 'https://example.invalid/owner/repo.git/': The requested URL returned error: 403",
      expected: 'auth',
    },
    {
      label: 'permission denied (publickey)',
      stderr: 'git@example.invalid: Permission denied (publickey).',
      expected: 'auth',
    },

    // --- non-fast-forward
    {
      label: 'classic non-fast-forward rejection',
      stderr:
        '! [rejected]        main -> main (non-fast-forward)\nerror: failed to push some refs\nhint: Updates were rejected because the tip of your current branch is behind',
      expected: 'non-fast-forward',
    },
    {
      label: '"fetch first" rejection',
      stderr: '! [rejected]        main -> main (fetch first)\nerror: failed to push some refs',
      expected: 'non-fast-forward',
    },

    // --- unreachable: the pre-existing broad patterns, still correctly
    // classified when NONE of the more specific 429/5xx/auth text is present.
    {
      label: 'could not resolve host',
      stderr: 'fatal: unable to access \'https://example.invalid/owner/repo.git/\': Could not resolve host: example.invalid',
      expected: 'unreachable',
    },
    {
      label: 'bare repo deleted mid-push (matches remoteAutoPush.integration.test.ts\'s fixture shape)',
      stderr: "fatal: could not read from remote repository.\n\nPlease make sure you have the correct access rights",
      expected: 'unreachable',
    },
    {
      label: 'connection refused',
      stderr: "fatal: unable to access 'https://example.invalid/owner/repo.git/': Failed to connect: Connection refused",
      expected: 'unreachable',
    },
    {
      label: 'repository not found',
      stderr: "remote: Repository not found.\nfatal: repository 'https://example.invalid/owner/repo.git/' not found",
      expected: 'unreachable',
    },

    // --- no-commits
    {
      label: 'unborn HEAD / no matching src refspec',
      stderr: "error: src refspec HEAD does not match any\nerror: failed to push some refs",
      expected: 'no-commits',
    },

    // --- unknown: something that matches none of the above patterns at all.
    {
      label: 'completely unrecognised stderr',
      stderr: 'fatal: some entirely novel git failure mode nobody has seen before',
      expected: 'unknown',
    },
  ];

  it.each(cases)('classifies "$label" as $expected', ({ stderr, expected }) => {
    expect(classifyGitError(stderr)).toBe(expected);
  });

  it('precedence: rate-limited/server-error patterns win over the broader unreachable "unable to access" pattern', () => {
    // Both of these stderr strings also match `m.includes('unable to access')`
    // (the unreachable pattern) — proving order matters, not just presence.
    const rateLimited =
      "fatal: unable to access 'https://example.invalid/owner/repo.git/': The requested URL returned error: 429";
    const serverError =
      "fatal: unable to access 'https://example.invalid/owner/repo.git/': The requested URL returned error: 500";
    expect(rateLimited).toContain('unable to access');
    expect(serverError).toContain('unable to access');
    expect(classifyGitError(rateLimited)).toBe('rate-limited');
    expect(classifyGitError(rateLimited)).not.toBe('unreachable');
    expect(classifyGitError(serverError)).toBe('server-error');
    expect(classifyGitError(serverError)).not.toBe('unreachable');
  });
});

describe('isRetryablePushError', () => {
  const allKinds: RemoteErrorKind[] = [
    'no-commits',
    'unreachable',
    'auth',
    'non-fast-forward',
    'timeout',
    'rate-limited',
    'server-error',
    'unknown',
  ];
  const retryable = new Set<RemoteErrorKind>(['timeout', 'rate-limited', 'server-error']);

  it.each(allKinds)('kind "%s" is retryable=%s', (kind) => {
    expect(isRetryablePushError(kind)).toBe(retryable.has(kind));
  });

  it('is true for exactly timeout, rate-limited, server-error and false for everything else', () => {
    const actuallyRetryable = allKinds.filter((k) => isRetryablePushError(k));
    expect(new Set(actuallyRetryable)).toEqual(retryable);
  });
});

describe('computeBackoffDelayMs', () => {
  it('doubles per attempt: base=1000 -> 1000, 2000, 4000, 8000 for attempts 1-4', () => {
    const base = 1000;
    const max = 30000;
    expect(computeBackoffDelayMs(1, base, max)).toBe(1000);
    expect(computeBackoffDelayMs(2, base, max)).toBe(2000);
    expect(computeBackoffDelayMs(3, base, max)).toBe(4000);
    expect(computeBackoffDelayMs(4, base, max)).toBe(8000);
  });

  it('caps at maxMs once the doubled value would exceed it', () => {
    // 1000 * 2^(6-1) = 32000, which exceeds a 30000 cap.
    expect(computeBackoffDelayMs(6, 1000, 30000)).toBe(30000);
    // A much larger attempt number must stay capped, not overflow or reset.
    expect(computeBackoffDelayMs(10, 1000, 30000)).toBe(30000);
    expect(computeBackoffDelayMs(20, 1000, 30000)).toBe(30000);
  });

  it('respects a small base/max pair (the test-suite override shape)', () => {
    // Mirrors vitest.config.ts's REMOTE_PUSH_RETRY_BASE_DELAY_MS=5 / MAX=20.
    expect(computeBackoffDelayMs(1, 5, 20)).toBe(5);
    expect(computeBackoffDelayMs(2, 5, 20)).toBe(10);
    expect(computeBackoffDelayMs(3, 5, 20)).toBe(20);
    expect(computeBackoffDelayMs(4, 5, 20)).toBe(20);
  });
});
