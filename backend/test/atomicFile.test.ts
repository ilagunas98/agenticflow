import fs from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { writeFileAtomic } from '../src/utils/atomicFile.js';

/**
 * Regression cover for the torn-read flake that has been triaged across
 * several loops: a reader catching `project.json` / `pipeline/state.json`
 * mid-overwrite and failing with `JSON.parse` "Unexpected end of JSON input"
 * (test/remoteAutoPush and test/pushMirrorFetchCycle both hit it under
 * full-suite load, while a background auto-push retry was rewriting
 * project.json).
 *
 * The property that matters is not "the write succeeds" but "a concurrent
 * reader never sees a half-written document" — so the interesting test is the
 * interleaved one below, which fails against a plain `fs.writeFile`.
 *
 * Owns its own subtree under test/.tmp-data, like every other file here.
 */
const ROOT = path.resolve(process.cwd(), 'test', '.tmp-data', 'atomic-file');

/** Big enough that a plain writeFile is not a single atomic-looking syscall. */
const BIG = JSON.stringify({ payload: 'x'.repeat(2_000_000) });
const SMALL = JSON.stringify({ payload: 'small' });

describe('utils/atomicFile.ts writeFileAtomic', () => {
  beforeAll(async () => {
    await fs.rm(ROOT, { recursive: true, force: true });
    await fs.mkdir(ROOT, { recursive: true });
  });

  afterAll(async () => {
    await fs.rm(ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('creates and then overwrites a file, leaving no temp file behind', async () => {
    const target = path.join(ROOT, 'basic.json');

    await writeFileAtomic(target, SMALL);
    expect(JSON.parse(await fs.readFile(target, 'utf8'))).toEqual({ payload: 'small' });

    await writeFileAtomic(target, JSON.stringify({ payload: 'replaced' }));
    expect(JSON.parse(await fs.readFile(target, 'utf8'))).toEqual({ payload: 'replaced' });

    // A leftover sibling temp file would accumulate silently in every project
    // directory, so assert the rename really consumed it.
    expect(await fs.readdir(ROOT)).toEqual(['basic.json']);
  });

  it('never lets a concurrent reader observe a partial document', async () => {
    const target = path.join(ROOT, 'interleaved.json');
    await writeFileAtomic(target, SMALL);

    // Hammer the file with reads while a much larger document replaces it.
    // Every read must parse — that is exactly the assertion that fails when
    // the write truncates in place.
    let stop = false;
    const reads = (async () => {
      const seen: string[] = [];
      while (!stop) {
        const raw = await fs.readFile(target, 'utf8');
        // Throws on a torn read; the whole point of the test.
        seen.push(JSON.parse(raw).payload.length === 5 ? 'old' : 'new');
      }
      return seen;
    })();

    for (let i = 0; i < 20; i += 1) await writeFileAtomic(target, BIG);
    stop = true;

    const seen = await reads;
    expect(seen.length).toBeGreaterThan(0);
    // And the final state is the last write, not a temp file's contents.
    expect(JSON.parse(await fs.readFile(target, 'utf8')).payload.length).toBe(2_000_000);
  });

  it('removes its temp file and rethrows when the write cannot land', async () => {
    // A directory that does not exist: writeFile fails before the rename.
    const target = path.join(ROOT, 'missing-dir', 'nope.json');

    await expect(writeFileAtomic(target, SMALL)).rejects.toThrow();
    // Nothing was created alongside the intended target's parent either.
    expect(await fs.readdir(ROOT)).not.toContain('missing-dir');
  });
});
