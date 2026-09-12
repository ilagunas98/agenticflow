import fs from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  buildBugfixSubmissionServer,
  SUBMIT_LEARNINGS_TOOL,
} from '../src/claude/tools/submissionTools.js';
import {
  createIdeationEntry,
  getIdeationEntry,
  listOpenBugEntries,
  updateIdeationEntry,
} from '../src/projects/ideationStore.js';
import * as paths from '../src/projects/paths.js';
import { createProject } from '../src/projects/projectStore.js';
import { bugfixSubmissionSchema } from '../src/projects/schemas.js';
import { readFrontmatterDoc } from '../src/utils/markdown.js';
import { callSdkTool } from './testHelpers.js';

/**
 * Covers loop-0030's second half: the Bug Fix stage's submission now names the
 * open bug reports it actually fixed (`addressedBugIds`), records them in
 * `bugfix/report.md`, and auto-archives the named ideation entries.
 *
 * The tool handler is invoked through its real MCP server over an in-memory
 * transport (`testHelpers.ts`'s `callSdkTool`), not by calling a copy of its
 * body — so the zod parameter schema, the `.default([])`, the report write and
 * the archive step are all exercised exactly as the SDK would drive them.
 *
 * The guard cases matter more than the happy path. `addressedBugIds` is a
 * *model's claim*, so it can name an id that never existed, one this loop
 * itself consumed, or a feature request; none of those may mutate anything,
 * and above all none may fail a Bug Fix run whose real, already-paid-for work
 * is done and whose report is already on disk.
 */

const PROJECT_ID = 'test-bugfix-submission-app';
// Its own project, because the archive-failure case deliberately breaks the
// ideation directory and that must not be visible to any other case.
const BROKEN_INBOX_ID = 'test-bugfix-submission-broken';

async function submit(
  projectId: string,
  loopId: string,
  args: Record<string, unknown>,
): Promise<void> {
  const handle = buildBugfixSubmissionServer({ projectId, loopId });
  expect(handle.wasSubmitted()).toBe(false);
  await callSdkTool(handle.server, SUBMIT_LEARNINGS_TOOL, args);
  // The gate really fired: a stage handler that resolves without this is
  // treated as never having produced its artifact.
  expect(handle.wasSubmitted()).toBe(true);
}

async function readReport(projectId: string, loopId: string) {
  const raw = await fs.readFile(paths.bugfixReportPath(projectId, loopId), 'utf8');
  const { data, content } = readFrontmatterDoc<Record<string, unknown>>(raw);
  return { raw, data, content };
}

describe('bug-fix submission: addressedBugIds (submissionTools.ts, schemas.ts)', () => {
  beforeAll(async () => {
    for (const id of [PROJECT_ID, BROKEN_INBOX_ID]) {
      await fs.rm(paths.projectDir(id), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      await createProject({ name: id, description: `Fixture for ${id}.` });
    }
  });

  afterAll(async () => {
    for (const id of [PROJECT_ID, BROKEN_INBOX_ID]) {
      await fs.rm(paths.projectDir(id), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  describe('bugfixSubmissionSchema', () => {
    it('defaults addressedBugIds to [] when the key is absent entirely', () => {
      // Every pre-loop-0030 report on disk omits the key, and so does any run
      // that fixed no filed bug: both must keep parsing.
      const parsed = bugfixSubmissionSchema.parse({ fixesSummary: 'Fixed a thing.' });
      expect(parsed.addressedBugIds).toEqual([]);
      expect(parsed.learnings).toEqual([]);
    });

    it('keeps the ids it is given, in order', () => {
      const parsed = bugfixSubmissionSchema.parse({
        fixesSummary: 'Fixed two filed bugs.',
        addressedBugIds: ['idea-0043', 'idea-0041'],
      });
      expect(parsed.addressedBugIds).toEqual(['idea-0043', 'idea-0041']);
    });

    it('rejects a non-string-array, rather than coercing it', () => {
      expect(() =>
        bugfixSubmissionSchema.parse({ fixesSummary: 'x', addressedBugIds: 'idea-0041' }),
      ).toThrow();
    });
  });

  describe('bugfix/report.md', () => {
    it('records the ids in frontmatter and in the body when there are any', async () => {
      const loopId = 'loop-0001';
      const bugA = await createIdeationEntry(PROJECT_ID, {
        title: 'Report-bearing bug A',
        body: 'It throws.',
        kind: 'bug',
        source: 'bug_hunt',
      });
      const bugB = await createIdeationEntry(PROJECT_ID, {
        title: 'Report-bearing bug B',
        body: 'It also throws.',
        kind: 'bug',
        source: 'human',
      });

      await submit(PROJECT_ID, loopId, {
        fixesSummary: 'Fixed both filed reports.',
        addressedBugIds: [bugA.id, bugB.id],
      });

      const { data, content } = await readReport(PROJECT_ID, loopId);
      expect(data.addressedBugIds).toEqual([bugA.id, bugB.id]);
      expect(data.loopId).toBe(loopId);
      // The body line exists too, so the ids survive for a reader (and for
      // Planning, which reads this doc back) that never parses frontmatter.
      expect(content).toContain(`**Addressed open bug reports:** ${bugA.id}, ${bugB.id}`);
      expect(content).toContain('Fixed both filed reports.');
    });

    it('omits the key entirely — not an empty array — when no ids were named', async () => {
      const loopId = 'loop-0002';
      await submit(PROJECT_ID, loopId, { fixesSummary: 'Fixed something nobody had filed.' });

      const { raw, data, content } = await readReport(PROJECT_ID, loopId);
      expect(data.addressedBugIds).toBeUndefined();
      expect(Object.keys(data)).not.toContain('addressedBugIds');
      // Not merely absent from the parsed object: the string never appears, so
      // no `addressedBugIds: []` noise line is written either.
      expect(raw).not.toContain('addressedBugIds');
      expect(content).not.toContain('Addressed open bug reports');
      expect(content).toContain('Fixed something nobody had filed.');
    });
  });

  describe('auto-archiving the addressed entries', () => {
    it("flips a pending kind:'bug' entry to archived, dropping it out of the open-bug queue", async () => {
      const loopId = 'loop-0003';
      const bug = await createIdeationEntry(PROJECT_ID, {
        title: 'Genuinely fixed bug',
        body: 'Crashes on save.',
        kind: 'bug',
        source: 'bug_hunt',
      });
      const openBefore = await listOpenBugEntries(PROJECT_ID);
      expect(openBefore.map((e) => e.id)).toContain(bug.id);

      await submit(PROJECT_ID, loopId, {
        fixesSummary: 'Fixed the save crash.',
        addressedBugIds: [bug.id],
      });

      // On disk, not just in memory.
      const after = await getIdeationEntry(PROJECT_ID, bug.id);
      expect(after.status).toBe('archived');
      // Which is the point: it leaves the shared "open bug" definition that
      // both the next Bug Fix prompt and Bug Hunt's do-not-resubmit list read.
      const openAfter = await listOpenBugEntries(PROJECT_ID);
      expect(openAfter.map((e) => e.id)).not.toContain(bug.id);
      // Nothing is deleted — `archived` is reversible from the GUI, which is
      // what makes acting on a model's unverified claim acceptable here.
      expect(after.title).toBe(bug.title);
      expect(after.kind).toBe('bug');
    });

    it('ignores an id that names no entry at all, and still succeeds', async () => {
      const loopId = 'loop-0004';
      await submit(PROJECT_ID, loopId, {
        fixesSummary: 'Claimed a bug that does not exist.',
        addressedBugIds: ['idea-9999'],
      });
      // The claim is recorded (it is what the model said) but nothing was
      // created to satisfy it.
      const { data } = await readReport(PROJECT_ID, loopId);
      expect(data.addressedBugIds).toEqual(['idea-9999']);
      await expect(getIdeationEntry(PROJECT_ID, 'idea-9999')).rejects.toThrow();
    });

    it('leaves a consumed entry alone — it is a loop in flight, not a fixed report', async () => {
      const loopId = 'loop-0005';
      const consumed = await createIdeationEntry(PROJECT_ID, {
        title: 'Consumed bug entry',
        body: 'Being worked right now.',
        kind: 'bug',
        source: 'bug_hunt',
      });
      await updateIdeationEntry(PROJECT_ID, consumed.id, { status: 'consumed', loopId });

      await submit(PROJECT_ID, loopId, {
        fixesSummary: 'Named an already-consumed entry.',
        addressedBugIds: [consumed.id],
      });

      const after = await getIdeationEntry(PROJECT_ID, consumed.id);
      expect(after.status).toBe('consumed');
      expect(after.loopId).toBe(loopId);
    });

    it("leaves a kind:'feature' entry alone, even a pending one", async () => {
      const loopId = 'loop-0006';
      const feature = await createIdeationEntry(PROJECT_ID, {
        title: 'A feature request, not a bug',
        body: 'Add a dark mode.',
        kind: 'feature',
      });

      await submit(PROJECT_ID, loopId, {
        fixesSummary: 'Named a feature request.',
        addressedBugIds: [feature.id],
      });

      const after = await getIdeationEntry(PROJECT_ID, feature.id);
      expect(after.status).toBe('pending');
      expect(after.kind).toBe('feature');
    });

    it('archives the good ids in a batch that also contains bad ones', async () => {
      const loopId = 'loop-0007';
      const good = await createIdeationEntry(PROJECT_ID, {
        title: 'Good id in a bad batch',
        body: 'Fixed for real.',
        kind: 'bug',
        source: 'human',
      });
      const alsoGood = await createIdeationEntry(PROJECT_ID, {
        title: 'Second good id in a bad batch',
        body: 'Also fixed.',
        kind: 'bug',
        source: 'human',
      });

      // The bad id sits *between* the two good ones: each id is guarded
      // individually, so one bad id must not skip the rest of the list.
      await submit(PROJECT_ID, loopId, {
        fixesSummary: 'Mixed batch.',
        addressedBugIds: [good.id, 'idea-8888', alsoGood.id],
      });

      expect((await getIdeationEntry(PROJECT_ID, good.id)).status).toBe('archived');
      expect((await getIdeationEntry(PROJECT_ID, alsoGood.id)).status).toBe('archived');
    });

    it('writes a complete, uncorrupted report even when the archive step cannot run at all', async () => {
      const loopId = 'loop-0001';
      const bug = await createIdeationEntry(BROKEN_INBOX_ID, {
        title: 'Bug in a soon-to-be-unreadable inbox',
        body: 'Throws on load.',
        kind: 'bug',
        source: 'bug_hunt',
      });

      // Replace the ideation *directory* with a regular file, so every read of
      // it fails with ENOTDIR. Deleting it would not do: a missing directory
      // reads back as an empty inbox, which is a degrade rather than a failure.
      await fs.rm(paths.ideationDir(BROKEN_INBOX_ID), { recursive: true, force: true });
      await fs.writeFile(paths.ideationDir(BROKEN_INBOX_ID), 'not a directory', 'utf8');

      // Does not throw: the report is already on disk by the time the archive
      // step runs, and the stage's paid-for work must not be lost to it.
      await submit(BROKEN_INBOX_ID, loopId, {
        fixesSummary: 'Fixed it, then the inbox broke.',
        addressedBugIds: [bug.id],
        learnings: [
          { category: 'testing', title: 'Archive failures are non-fatal', body: 'Report write comes first.' },
        ],
      });

      const { data, content } = await readReport(BROKEN_INBOX_ID, loopId);
      expect(data.addressedBugIds).toEqual([bug.id]);
      expect(data.learningsCount).toBe(1);
      expect(content).toContain(`**Addressed open bug reports:** ${bug.id}`);
      expect(content).toContain('Fixed it, then the inbox broke.');
    });
  });
});
