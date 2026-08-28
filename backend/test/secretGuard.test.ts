import { describe, expect, it } from 'vitest';
import { findBlockedPaths } from '../src/git/secretGuard.js';

// Pure-function suite: no fixtures, no temp dirs, nothing shared. The denylist
// is the gate standing between "auto-commit everything in code/" and "publish
// a key to GitHub", so it gets tested on its own rather than only through the
// push routes that call it.
describe('secretGuard: findBlockedPaths', () => {
  it('blocks real dotenv files but not the committable templates', () => {
    expect(findBlockedPaths(['.env'])).toEqual(['.env']);
    expect(findBlockedPaths(['backend/.env'])).toEqual(['backend/.env']);
    expect(findBlockedPaths(['.env.local'])).toEqual(['.env.local']);
    expect(findBlockedPaths(['.env.production'])).toEqual(['.env.production']);

    // This repo commits backend/.env.example itself — treating templates as
    // secrets would block a perfectly ordinary commit.
    expect(findBlockedPaths(['.env.example'])).toEqual([]);
    expect(findBlockedPaths(['backend/.env.example'])).toEqual([]);
    expect(findBlockedPaths(['.env.sample', '.env.template'])).toEqual([]);
  });

  it('blocks private keys and certificate bundles anywhere in the tree', () => {
    expect(findBlockedPaths(['certs/server.pem'])).toEqual(['certs/server.pem']);
    expect(findBlockedPaths(['deploy/prod.key'])).toEqual(['deploy/prod.key']);
    expect(findBlockedPaths(['a/b/c/bundle.p12'])).toEqual(['a/b/c/bundle.p12']);
    expect(findBlockedPaths(['store.jks', 'app.keystore', 'w.pfx'])).toEqual([
      'store.jks',
      'app.keystore',
      'w.pfx',
    ]);
  });

  it('blocks ssh private keys by name, and everything under .ssh/ by location', () => {
    expect(findBlockedPaths(['.ssh/id_rsa'])).toEqual(['.ssh/id_rsa']);
    expect(findBlockedPaths(['id_ed25519'])).toEqual(['id_ed25519']);

    // A loose public key is meant to be shared, so the *name* rule lets it by.
    expect(findBlockedPaths(['id_ed25519.pub'])).toEqual([]);
    // But an entire .ssh/ directory has no business in a project repo, so the
    // *location* rule blocks even the public half. Location wins over name.
    expect(findBlockedPaths(['.ssh/id_rsa.pub'])).toEqual(['.ssh/id_rsa.pub']);
  });

  it('blocks credential files by name and anything under an .ssh/ or .aws/ directory', () => {
    expect(findBlockedPaths(['.npmrc', '.netrc', 'credentials.json'])).toEqual([
      '.npmrc',
      '.netrc',
      'credentials.json',
    ]);
    expect(findBlockedPaths(['.aws/credentials'])).toEqual(['.aws/credentials']);
    expect(findBlockedPaths(['config/.ssh/known_hosts'])).toEqual(['config/.ssh/known_hosts']);
  });

  it('passes ordinary source files through untouched', () => {
    expect(
      findBlockedPaths([
        'src/index.ts',
        'README.md',
        'package.json',
        'src/keyboard.ts',
        'docs/monkey.pemphigus.md',
        'src/components/Keystone.tsx',
      ]),
    ).toEqual([]);
  });

  it('returns every blocked path, not just the first, and preserves input order', () => {
    expect(findBlockedPaths(['src/a.ts', '.env', 'src/b.ts', 'x.pem'])).toEqual(['.env', 'x.pem']);
  });

  it('normalises backslash-separated paths so a Windows-style path cannot slip past', () => {
    expect(findBlockedPaths(['backend\\.env'])).toEqual(['backend\\.env']);
  });
});
