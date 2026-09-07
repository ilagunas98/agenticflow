import fs from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createIdeationEntry,
  getIdeationEntry,
  listIdeationEntries,
  updateIdeationEntry,
} from '../src/projects/ideationStore.js';
import * as paths from '../src/projects/paths.js';
import { createProject } from '../src/projects/projectStore.js';
import { ideationFrontmatterSchema, ideationKindSchema, ideationSourceSchema } from '../src/projects/schemas.js';
import { bugFileName } from '../src/utils/ids.js';

// Covers loop-0022's addition of `kind: 'feature' | 'bug'` to the ideation
// inbox (projects/schemas.ts, projects/ideationStore.ts, utils/ids.ts). Two
// things matter here: every pre-existing on-disk entry (written before `kind`
// existed) must keep parsing as `'feature'` rather than throwing, and a bug
// report must land under the `-bug-` filename convention regardless of its
// `source`.

const PROJECT_ID = 'test-ideation-store-app';

describe('ideation store: projects/ideationStore.ts + schemas.ts kind field', () => {
  beforeAll(async () => {
    await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
    await createProject({ name: 'Test Ideation Store App', description: 'Fixture.' });
  });

  afterAll(async () => {
    await fs.rm(paths.projectDir(PROJECT_ID), { recursive: true, force: true });
  });

  it('ideationKindSchema accepts only feature/bug', () => {
    expect(ideationKindSchema.parse('feature')).toBe('feature');
    expect(ideationKindSchema.parse('bug')).toBe('bug');
    expect(() => ideationKindSchema.parse('epic')).toThrow();
  });

  it('ideationSourceSchema now also accepts bug_hunt, alongside the pre-existing human/suggestion', () => {
    expect(ideationSourceSchema.parse('human')).toBe('human');
    expect(ideationSourceSchema.parse('suggestion')).toBe('suggestion');
    expect(ideationSourceSchema.parse('bug_hunt')).toBe('bug_hunt');
  });

  it('defaults kind to "feature" when parsing frontmatter that predates the field entirely', () => {
    const parsed = ideationFrontmatterSchema.parse({
      id: 'idea-0001',
      source: 'human',
      status: 'pending',
      createdAt: new Date().toISOString(),
      title: 'A pre-existing idea with no kind field',
    });
    expect(parsed.kind).toBe('feature');
  });

  it('createIdeationEntry defaults kind to "feature" and uses the ordinary filename convention', async () => {
    const entry = await createIdeationEntry(PROJECT_ID, {
      title: 'Add a settings screen',
      body: 'Users want to configure things.',
    });
    expect(entry.kind).toBe('feature');
    expect(entry.fileName).not.toContain('-bug-');
  });

  it('createIdeationEntry({kind: "bug"}) uses the bug filename convention regardless of source', async () => {
    const humanBug = await createIdeationEntry(PROJECT_ID, {
      title: 'Export button does nothing on Safari',
      body: '## What\'s the bug?\n\nNothing happens.\n\n## What triggered it?\n\nClicking export on Safari.',
      kind: 'bug',
      source: 'human',
    });
    expect(humanBug.kind).toBe('bug');
    expect(humanBug.source).toBe('human');
    expect(humanBug.fileName).toBe(bugFileName(2, 'export-button-does-nothing-on-safari'));

    const huntedBug = await createIdeationEntry(PROJECT_ID, {
      title: 'Race condition in the scheduler tick',
      body: '## What\'s the bug?\n\nTwo ticks can fire the same task.\n\n## What triggered it?\n\nA slow tick overlapping the next interval.',
      kind: 'bug',
      source: 'bug_hunt',
    });
    expect(huntedBug.kind).toBe('bug');
    expect(huntedBug.source).toBe('bug_hunt');
    expect(huntedBug.fileName).toContain('-bug-');
  });

  it('a stored entry round-trips through listIdeationEntries/getIdeationEntry with its kind intact', async () => {
    const entries = await listIdeationEntries(PROJECT_ID);
    const bug = entries.find((e) => e.title === 'Export button does nothing on Safari');
    expect(bug?.kind).toBe('bug');

    const feature = entries.find((e) => e.title === 'Add a settings screen');
    expect(feature?.kind).toBe('feature');

    const fetched = await getIdeationEntry(PROJECT_ID, bug!.id);
    expect(fetched.kind).toBe('bug');
  });

  it('an on-disk entry written before kind existed still parses, defaulting to feature', async () => {
    const dir = paths.ideationDir(PROJECT_ID);
    await fs.mkdir(dir, { recursive: true });
    const legacyFileName = '0099-legacy-idea.md';
    const legacyRaw = [
      '---',
      'id: idea-0099',
      'source: human',
      'status: pending',
      "createdAt: '2020-01-01T00:00:00.000Z'",
      'title: A legacy idea with no kind field',
      '---',
      '',
      'Body text.',
      '',
    ].join('\n');
    await fs.writeFile(`${dir}/${legacyFileName}`, legacyRaw, 'utf8');

    const entries = await listIdeationEntries(PROJECT_ID);
    const legacy = entries.find((e) => e.id === 'idea-0099');
    expect(legacy).toBeDefined();
    expect(legacy?.kind).toBe('feature');
  });

  it('updateIdeationEntry can archive a pending entry, and the frontmatter round-trips via listIdeationEntries', async () => {
    const entry = await createIdeationEntry(PROJECT_ID, {
      title: 'Archive-cycle test idea',
      body: 'This entry will be archived and then restored.',
    });
    expect(entry.status).toBe('pending');

    const archived = await updateIdeationEntry(PROJECT_ID, entry.id, { status: 'archived' });
    expect(archived.status).toBe('archived');

    const afterArchive = await listIdeationEntries(PROJECT_ID);
    expect(afterArchive.find((e) => e.id === entry.id)?.status).toBe('archived');
  });

  it('updateIdeationEntry can restore an archived entry back to pending, and the frontmatter round-trips via listIdeationEntries', async () => {
    const entries = await listIdeationEntries(PROJECT_ID);
    const archivedEntry = entries.find((e) => e.title === 'Archive-cycle test idea');
    expect(archivedEntry?.status).toBe('archived');

    const restored = await updateIdeationEntry(PROJECT_ID, archivedEntry!.id, { status: 'pending' });
    expect(restored.status).toBe('pending');

    const afterRestore = await listIdeationEntries(PROJECT_ID);
    expect(afterRestore.find((e) => e.id === archivedEntry!.id)?.status).toBe('pending');
  });
});
