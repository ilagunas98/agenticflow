import fs from 'node:fs/promises';
import type { FastifyInstance } from 'fastify';
import * as paths from '../../projects/paths.js';
import { readKnowledgeEntries } from '../../knowledge/knowledgeStore.js';

async function readIfExists(p: string): Promise<string | undefined> {
  try {
    return await fs.readFile(p, 'utf8');
  } catch {
    return undefined;
  }
}

export async function knowledgeRoutes(app: FastifyInstance): Promise<void> {
  app.get('/:id/knowledge', async (request) => {
    const { id } = request.params as { id: string };
    const { category, tag } = request.query as { category?: string; tag?: string };
    let entries = await readKnowledgeEntries(id);
    if (category) entries = entries.filter((e) => e.category === category);
    if (tag) entries = entries.filter((e) => e.tags.includes(tag));
    return entries.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  });

  app.get('/:id/knowledge/index', async (request, reply) => {
    const { id } = request.params as { id: string };
    const raw = await readIfExists(paths.knowledgeIndexPath(id));
    if (raw === undefined) {
      reply.code(404);
      return { error: 'No knowledge index found for this project.' };
    }
    reply.type('text/markdown');
    return raw;
  });
}
