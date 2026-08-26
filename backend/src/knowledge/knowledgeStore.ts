import fs from 'node:fs/promises';
import * as paths from '../projects/paths.js';
import { type KnowledgeEntry, knowledgeEntrySchema } from '../projects/schemas.js';
import { shortId } from '../utils/ids.js';

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

export interface NewKnowledgeEntry {
  category: string;
  title: string;
  body: string;
  tags?: string[];
}

/** Appends learnings from a Bug-Fix stage run and regenerates the digest — no extra LLM call (MVP). */
export async function appendKnowledgeEntries(
  projectId: string,
  loopId: string,
  entries: NewKnowledgeEntry[],
): Promise<KnowledgeEntry[]> {
  const full: KnowledgeEntry[] = entries.map((e) =>
    knowledgeEntrySchema.parse({
      id: `k-${shortId()}`,
      loopId,
      category: e.category,
      title: e.title,
      body: e.body,
      tags: e.tags ?? [],
      createdAt: new Date().toISOString(),
    }),
  );

  if (full.length > 0) {
    const lines = `${full.map((e) => JSON.stringify(e)).join('\n')}\n`;
    await fs.mkdir(paths.knowledgeDir(projectId), { recursive: true });
    await fs.appendFile(paths.knowledgeJsonlPath(projectId), lines, 'utf8');
    await regenerateKnowledgeIndex(projectId);
  }
  return full;
}

export async function readKnowledgeEntries(projectId: string): Promise<KnowledgeEntry[]> {
  const p = paths.knowledgeJsonlPath(projectId);
  if (!(await pathExists(p))) return [];
  const raw = await fs.readFile(p, 'utf8');
  return raw
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => knowledgeEntrySchema.parse(JSON.parse(line)));
}

const MAX_ENTRIES_PER_CATEGORY = 5;

/**
 * Deterministic digest: most-recent N entries per category. This is the mechanism
 * by which loop N+1's Planning/Agent-Design/Implementation prompts benefit from
 * loop N's learnings, per the plan's Knowledge Base section. No LLM call for the MVP.
 */
export async function regenerateKnowledgeIndex(projectId: string): Promise<string> {
  const entries = await readKnowledgeEntries(projectId);
  let doc: string;

  if (entries.length === 0) {
    doc = '# Knowledge Index\n\nNo learnings recorded yet.\n';
  } else {
    const byCategory = new Map<string, KnowledgeEntry[]>();
    for (const entry of entries) {
      const list = byCategory.get(entry.category) ?? [];
      list.push(entry);
      byCategory.set(entry.category, list);
    }

    const sections: string[] = ['# Knowledge Index', ''];
    for (const [category, list] of [...byCategory.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      sections.push(`## ${category}`, '');
      const recent = [...list]
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, MAX_ENTRIES_PER_CATEGORY);
      for (const entry of recent) {
        const tags = entry.tags.length ? ` _(${entry.tags.join(', ')})_` : '';
        sections.push(`- **${entry.title}**${tags} — ${entry.body} (${entry.loopId})`);
      }
      sections.push('');
    }
    doc = sections.join('\n');
  }

  await fs.mkdir(paths.knowledgeDir(projectId), { recursive: true });
  await fs.writeFile(paths.knowledgeIndexPath(projectId), doc, 'utf8');
  return doc;
}
