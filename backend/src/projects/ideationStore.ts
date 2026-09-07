import fs from 'node:fs/promises';
import path from 'node:path';
import * as paths from './paths.js';
import {
  type IdeationEntry,
  ideationEntrySchema,
  type IdeationFrontmatter,
  ideationFrontmatterSchema,
} from './schemas.js';
import { bugFileName, ideationFileName, slugify, suggestionFileName } from '../utils/ids.js';
import { readFrontmatterDoc, writeFrontmatterDoc } from '../utils/markdown.js';
import { logger } from '../utils/logger.js';

export class IdeationEntryNotFoundError extends Error {
  constructor(entryId: string) {
    super(`Ideation entry not found: ${entryId}`);
    this.name = 'IdeationEntryNotFoundError';
  }
}

/**
 * The ideation inbox: `ideation/NNNN-<slug>.md` files, each a Markdown doc with
 * `{id, source, status, createdAt, title}` frontmatter. Human-authored entries and
 * repo-watcher suggestions live side by side here; starting a loop *consumes* one
 * (see orchestrator/loopLifecycle.ts), which snapshots it into the loop directory
 * and flips its status to `consumed`.
 */

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

function parseEntry(fileName: string, raw: string): IdeationEntry | null {
  try {
    const { data, content } = readFrontmatterDoc<Record<string, unknown>>(raw);
    const frontmatter = ideationFrontmatterSchema.parse(data);
    return ideationEntrySchema.parse({ ...frontmatter, fileName, body: content });
  } catch (err) {
    logger.warn({ fileName, err }, 'skipping unparseable ideation entry');
    return null;
  }
}

export async function listIdeationEntries(projectId: string): Promise<IdeationEntry[]> {
  const dir = paths.ideationDir(projectId);
  if (!(await pathExists(dir))) return [];
  const fileNames = (await fs.readdir(dir)).filter((f) => f.endsWith('.md')).sort();

  const entries: IdeationEntry[] = [];
  for (const fileName of fileNames) {
    const raw = await fs.readFile(path.join(dir, fileName), 'utf8');
    const entry = parseEntry(fileName, raw);
    if (entry) entries.push(entry);
  }
  return entries;
}

export async function getIdeationEntry(projectId: string, entryId: string): Promise<IdeationEntry> {
  const entry = (await listIdeationEntries(projectId)).find((e) => e.id === entryId);
  if (!entry) throw new IdeationEntryNotFoundError(entryId);
  return entry;
}

async function nextSequence(projectId: string): Promise<number> {
  const entries = await listIdeationEntries(projectId);
  const highest = entries.reduce((max, e) => {
    const seq = Number.parseInt(e.fileName.slice(0, 4), 10);
    return Number.isNaN(seq) ? max : Math.max(max, seq);
  }, 0);
  return highest + 1;
}

function renderEntry(frontmatter: IdeationFrontmatter, body: string): string {
  // Drop undefined keys so gray-matter doesn't emit `key: null` lines for them.
  const clean = Object.fromEntries(
    Object.entries(frontmatter).filter(([, v]) => v !== undefined),
  );
  return writeFrontmatterDoc(clean, body.trim());
}

export interface NewIdeationEntry {
  title: string;
  body: string;
  source?: IdeationFrontmatter['source'];
  fromCommits?: string[];
  kind?: IdeationFrontmatter['kind'];
}

export async function createIdeationEntry(
  projectId: string,
  input: NewIdeationEntry,
): Promise<IdeationEntry> {
  const dir = paths.ideationDir(projectId);
  await fs.mkdir(dir, { recursive: true });

  const seq = await nextSequence(projectId);
  const source = input.source ?? 'human';
  const kind = input.kind ?? 'feature';
  const slug = slugify(input.title);
  // Filename picked by kind first — a bug report gets `bugFileName` regardless
  // of its source — falling back to today's source-based choice otherwise.
  const fileName =
    kind === 'bug'
      ? bugFileName(seq, slug)
      : source === 'suggestion'
        ? suggestionFileName(seq, slug)
        : ideationFileName(seq, slug);

  const frontmatter: IdeationFrontmatter = {
    id: `idea-${String(seq).padStart(4, '0')}`,
    source,
    status: 'pending',
    createdAt: new Date().toISOString(),
    title: input.title,
    fromCommits: input.fromCommits,
    kind,
  };

  await fs.writeFile(path.join(dir, fileName), renderEntry(frontmatter, input.body), 'utf8');
  return ideationEntrySchema.parse({ ...frontmatter, fileName, body: input.body.trim() });
}

/** Rewrites an entry in place, keeping its id/filename/createdAt stable. */
export async function updateIdeationEntry(
  projectId: string,
  entryId: string,
  patch: Partial<Pick<IdeationFrontmatter, 'title' | 'status' | 'consumedAt' | 'loopId'>> & {
    body?: string;
  },
): Promise<IdeationEntry> {
  const existing = await getIdeationEntry(projectId, entryId);
  const { fileName, body, ...frontmatter } = existing;

  const updated: IdeationFrontmatter = {
    ...frontmatter,
    title: patch.title ?? frontmatter.title,
    status: patch.status ?? frontmatter.status,
    consumedAt: patch.consumedAt ?? frontmatter.consumedAt,
    loopId: patch.loopId ?? frontmatter.loopId,
  };
  const updatedBody = patch.body ?? body;

  await fs.writeFile(
    path.join(paths.ideationDir(projectId), fileName),
    renderEntry(updated, updatedBody),
    'utf8',
  );
  return ideationEntrySchema.parse({ ...updated, fileName, body: updatedBody.trim() });
}

export async function deleteIdeationEntry(projectId: string, entryId: string): Promise<void> {
  const entry = await getIdeationEntry(projectId, entryId);
  await fs.rm(path.join(paths.ideationDir(projectId), entry.fileName));
}
