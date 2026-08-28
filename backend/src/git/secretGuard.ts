/**
 * The gate in front of auto-commit. `code/` is a working tree Claude writes
 * into under `bypassPermissions` during Implementation and Bug Fix, so
 * "commit whatever is dirty, then push to GitHub" is the one path in this
 * codebase that could publish a credential — every other credential rule
 * (validateRemoteUrl, scrubSecrets, the never-persisted credentialed URL)
 * guards a string we build ourselves, not a file some stage wrote.
 *
 * This is a *path-shape* denylist, deliberately not a content scanner: it
 * catches the well-known names a secret lives under. It cannot catch a token
 * pasted into `src/config.ts`, and it is not advertised as if it could. See
 * `workingTreeCommit.ts` for the fail-closed behaviour — a hit aborts the
 * whole push rather than committing everything except the blocked file, since
 * a partial commit would quietly publish the rest.
 */

/** Templates that share the `.env` prefix but are meant to be committed. */
const ENV_TEMPLATE_SUFFIXES = ['example', 'sample', 'template', 'dist'];

const BLOCKED_BASENAME_PATTERNS: RegExp[] = [
  // `.env`, `.env.local`, `.env.production` — but see ENV_TEMPLATE_SUFFIXES.
  /^\.env(\..+)?$/i,
  // Private keys and certificate/keystore bundles.
  /\.(pem|key|p12|pfx|jks|keystore|asc|ppk)$/i,
  // OpenSSH private keys. The `.pub` half is public by design, so it is
  // excluded here rather than filtered later.
  /^id_(rsa|dsa|ecdsa|ed25519)(?!\.pub)/i,
  // Credential files with conventional fixed names.
  /^\.?(npmrc|netrc|pgpass|htpasswd)$/i,
  /^_netrc$/i,
  /^credentials\.(json|ya?ml|ini|txt)$/i,
  /^service-account.*\.json$/i,
];

/** Any file living under one of these directories is a credential by location. */
const BLOCKED_DIR_SEGMENTS = ['.ssh', '.aws', '.gnupg'];

function isEnvTemplate(basename: string): boolean {
  const lower = basename.toLowerCase();
  return ENV_TEMPLATE_SUFFIXES.some((suffix) => lower === `.env.${suffix}`);
}

function isBlocked(repoRelativePath: string): boolean {
  // Normalise separators before splitting: a `backend\.env` entry must not
  // read as a single opaque basename that matches nothing.
  const segments = repoRelativePath.replace(/\\/g, '/').split('/').filter(Boolean);
  if (segments.length === 0) return false;

  if (segments.slice(0, -1).some((segment) => BLOCKED_DIR_SEGMENTS.includes(segment.toLowerCase()))) {
    return true;
  }

  const basename = segments[segments.length - 1];
  if (basename === undefined) return false;
  if (isEnvTemplate(basename)) return false;
  return BLOCKED_BASENAME_PATTERNS.some((pattern) => pattern.test(basename));
}

/**
 * Returns every path that must not be committed, in the order given. An empty
 * array means the set is safe to stage.
 */
export function findBlockedPaths(repoRelativePaths: string[]): string[] {
  return repoRelativePaths.filter(isBlocked);
}
