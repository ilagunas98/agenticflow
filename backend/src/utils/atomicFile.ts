import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Overwrite a file so that a concurrent reader never observes a partial one.
 *
 * `fs.writeFile` truncates and then streams: a reader that opens the file in
 * between sees an empty or half-written document. That is not theoretical here
 * — `project.json` and `pipeline/state.json` are written by fire-and-forget
 * background work (auto-push and its retries, the suggestion scan, auto-advance)
 * while routes, tests and the SSE layer read them, and the resulting
 * `JSON.parse` "Unexpected end of JSON input" has been diagnosed as a
 * low-frequency flake across several loops (see CLAUDE.md's notes on the
 * project.json race).
 *
 * Writing a sibling temp file and `rename`-ing it over the target closes that
 * window: POSIX `rename(2)` is atomic within a filesystem, so every reader sees
 * either the whole old file or the whole new one. The temp file is a sibling
 * (never in `os.tmpdir()`) precisely so the rename stays within one filesystem —
 * across devices it would degrade to a copy, which is the non-atomic behaviour
 * this exists to avoid.
 *
 * This is not a lock and does not serialise concurrent *writers*: last rename
 * wins, exactly as last write did before. It only removes the torn read.
 */
let counter = 0;

export async function writeFileAtomic(filePath: string, data: string): Promise<void> {
  const dir = path.dirname(filePath);
  const tmp = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${counter++}`);
  try {
    await fs.writeFile(tmp, data, 'utf8');
    await fs.rename(tmp, filePath);
  } catch (err) {
    // Never leave a temp file behind on a failed write; the caller sees the
    // original error, exactly as it would have from a plain writeFile.
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}
